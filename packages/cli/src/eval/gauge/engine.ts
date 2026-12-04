import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { renderExample, toText } from "@copybook/core";
import type { ParamsShape } from "@copybook/core";

import type { GaugeAgent, GaugeEvalOptions } from "../define";
import { findCached, readHistory } from "../history";
import type { EvalResult, EvalTrial } from "../types";
import {
  createGaugeCli,
  gaugeVersion,
  hasGaugeWorkspace,
  hostedProblem,
  localRuntimeProblem,
} from "./cli";
import type { GaugeCli, GaugeSettings } from "./cli";
import { evalSetSpec, listEvalSets, syncEvalSet } from "./eval-sets";
import type { SyncAction } from "./eval-sets";
import { resolveJudge } from "./judge";
import type { Judge } from "./judge";
import { errorMessage, jobKey, runHosted, runLocal } from "./runs";
import type { EvalLaunch, GaugeJob, RunContext, RunOutcome } from "./runs";

export interface GaugeRunSettings extends Omit<GaugeSettings, "judge"> {
  /** The `gauge` binary. Defaults to `gauge` on PATH. */
  command?: string;
  judge?: GaugeSettings["judge"] | Judge;
}

export interface GaugeTarget {
  contentHash: string;
  definition: Parameters<typeof renderExample>[0];
  spec: { id: string; options: GaugeEvalOptions<ParamsShape> };
}

/** What the Gauge engine needs from `runEvals`. */
export interface GaugeEngineInput {
  agents?: readonly string[];
  budgetUsd?: number;
  force?: boolean;
  gauge?: GaugeRunSettings;
  historyDir?: string;
  /** Called once the prompts' eval sets are saved in Gauge. */
  onEvalSets?: (sets: readonly SyncedEvalSet[]) => void;
  onResult?: (result: EvalResult) => void;
  /** The prompt's values, filled the way Copybook's own runner fills them. */
  promptValues: (target: GaugeTarget) => Record<string, unknown>;
  root: string;
  trials?: number;
}

interface Job {
  agent: GaugeAgent;
  target: GaugeTarget;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const FINGERPRINT_LENGTH = 8;

/** A short hash of what Gauge is asked to judge, beyond the prompt text. */
const specFingerprint = (options: GaugeEvalOptions<ParamsShape>) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        criteria: options.criteria,
        inputs: options.inputs ?? [],
        repo: options.repo ?? null,
      })
    )
    .digest("hex")
    .slice(0, FINGERPRINT_LENGTH);
const NOT_INSTALLED =
  "The Gauge CLI isn't installed. Install it with npm i -g @withgauge/cli (Node 22.13 or later).";

const sum = (values: readonly number[]) => {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total;
};

const selectJobs = (
  targets: readonly GaugeTarget[],
  agents: readonly string[] | undefined
): Job[] =>
  targets.flatMap((target) =>
    target.spec.options.agents
      .filter(
        (agent) =>
          !agents || agents.includes(agent) || agents.includes(`gauge:${agent}`)
      )
      .map((agent) => ({ agent, target }))
  );

const resultBase = (job: Job) => ({
  agent: `gauge:${job.agent}`,
  contentHash: job.target.contentHash,
  engine: "gauge" as const,
  id: job.target.spec.id,
  threshold: job.target.spec.options.passRate ?? 1,
});

const skipped = (
  job: Job,
  reason: string,
  agentVersion: string
): EvalResult => ({
  ...resultBase(job),
  agentVersion,
  costUsd: 0,
  passRate: 0,
  reason,
  status: "skip",
  trials: [],
});

/** Why no Gauge job can run on this machine, if anything stops all of them. */
const blocker = async (
  cli: GaugeCli,
  settings: GaugeRunSettings,
  judge: Judge | undefined
) => {
  if (settings.hosted) {
    return hostedProblem(cli);
  }
  const problem = await localRuntimeProblem(cli, settings);
  if (problem) {
    return problem;
  }
  return judge && !(await judge.available())
    ? `The judge, ${judge.name}, isn't installed. Install it, or set gauge.judge in copybook.config.ts.`
    : undefined;
};

/** Creates Gauge's private `.gauge/` state on first use. Returns a problem, if any. */
const ensureWorkspace = async (
  cli: GaugeCli,
  settings: GaugeRunSettings,
  root: string
) => {
  if (settings.hosted || hasGaugeWorkspace(root)) {
    return;
  }
  const init = await cli.run(["init"]);
  return init.code === 0
    ? undefined
    : `gauge init failed: ${init.output.trim().slice(0, 300)}`;
};

/* oxlint-disable no-await-in-loop -- history files are read once per prompt. */

/** Splits jobs into cached results and jobs to run. */
const splitCached = async (
  jobs: readonly Job[],
  input: GaugeEngineInput,
  versionOf: (job: Job) => string
) => {
  const cached: EvalResult[] = [];
  const pending: Job[] = [];
  const histories = new Map<string, Awaited<ReturnType<typeof readHistory>>>();
  for (const job of jobs) {
    const { id } = job.target.spec;
    if (input.historyDir && !histories.has(id)) {
      histories.set(id, await readHistory(input.historyDir, id));
    }
    const hit = input.force
      ? undefined
      : findCached(histories.get(id) ?? [], {
          ...resultBase(job),
          agentVersion: versionOf(job),
        });
    if (hit) {
      cached.push({
        ...resultBase(job),
        agentVersion: versionOf(job),
        costUsd: 0,
        passRate: hit.passRate,
        reason: `unchanged since ${hit.date}`,
        status: "cached",
        trials: [],
      });
    } else {
      pending.push(job);
    }
  }
  return { cached, pending };
};

/* oxlint-enable no-await-in-loop */

const renderPrompt = (target: GaugeTarget, input: GaugeEngineInput) =>
  toText(
    renderExample(target.definition, { values: input.promptValues(target) })
  );

/** The pending jobs grouped by prompt, each with the agents still to run. */
const byPrompt = (pending: readonly Job[]) => {
  const groups = new Map<
    string,
    { agents: GaugeAgent[]; target: GaugeTarget }
  >();
  for (const job of pending) {
    const entry = groups.get(job.target.spec.id) ?? {
      agents: [],
      target: job.target,
    };
    entry.agents.push(job.agent);
    groups.set(job.target.spec.id, entry);
  }
  return [...groups.values()];
};

export interface SyncedEvalSet {
  action: SyncAction;
  evalId: string;
  id: string;
}

/* oxlint-disable no-await-in-loop -- eval sets are created one at a time. */

/**
 * Creates or updates one Gauge eval set per prompt, named and tagged so
 * Gauge groups them, and returns what to launch. A prompt whose eval set
 * can't be saved fails with Gauge's message.
 */
const syncEvalSets = async (
  cli: GaugeCli,
  pending: readonly Job[],
  input: GaugeEngineInput,
  hosted: boolean
) => {
  const launches: EvalLaunch[] = [];
  const synced: SyncedEvalSet[] = [];
  const errors = new Map<string, string>();
  const groups = byPrompt(pending);
  const directory = await mkdtemp(path.join(os.tmpdir(), "copybook-gauge-"));
  try {
    const saved = await listEvalSets(cli);
    for (const { agents, target } of groups) {
      const { definition, spec } = target;
      const { options } = spec;
      try {
        const set = await syncEvalSet(
          cli,
          evalSetSpec({
            id: spec.id,
            options,
            placements: definition.placements ?? [],
            prompt: renderPrompt(target, input),
            ...(definition.title ? { title: definition.title } : {}),
          }),
          saved,
          { directory, hosted }
        );
        synced.push({ action: set.action, evalId: set.id, id: spec.id });
        launches.push({
          agents: agents.map((agent) => ({
            agent,
            models: [...(options.models ?? [])],
          })),
          evalId: set.id,
          id: spec.id,
          inputs: options.inputs ?? [],
          samples: input.trials ?? options.trials ?? 1,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        });
      } catch (error) {
        for (const agent of agents) {
          errors.set(
            jobKey(spec.id, agent),
            `Couldn't save the eval set: ${errorMessage(error)}`
          );
        }
      }
    }
  } catch (error) {
    for (const job of pending) {
      errors.set(
        jobKey(job.target.spec.id, job.agent),
        `Couldn't list Gauge's eval sets: ${errorMessage(error)}`
      );
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
  return { errors, launches, synced };
};

/* oxlint-enable no-await-in-loop */

const runJobs = (pending: readonly Job[], input: GaugeEngineInput) =>
  new Map<string, GaugeJob>(
    pending.map((job) => [
      jobKey(job.target.spec.id, job.agent),
      {
        agent: job.agent,
        criteria: job.target.spec.options.criteria,
        id: job.target.spec.id,
        prompt: renderPrompt(job.target, input),
        timeoutMs: job.target.spec.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
    ])
  );

const toResult = (
  job: Job,
  outcome: RunOutcome,
  agentVersion: string
): EvalResult => {
  const key = jobKey(job.target.spec.id, job.agent);
  const trials = (outcome.records.get(key) ?? [])
    .toSorted((a, b) => a.sample - b.sample)
    .map((record) => record.trial);
  const error = outcome.errors.get(key);
  const skip = outcome.skips.get(key);
  if (trials.length === 0 && skip && !error) {
    return skipped(job, skip, agentVersion);
  }
  if (trials.length === 0) {
    const failed: EvalTrial = {
      agentExitCode: null,
      assertions: [],
      calls: [],
      durationMs: 0,
      error: error ?? "Gauge returned no runs for this prompt and agent.",
      passed: false,
      timedOut: false,
      trial: 1,
    };
    return {
      ...resultBase(job),
      agentVersion,
      costUsd: 0,
      passRate: 0,
      status: "fail",
      trials: [failed],
    };
  }
  const passRate =
    trials.filter((trial) => trial.passed).length / trials.length;
  // An execution error, such as a run that never came back, fails the
  // prompt even when the runs that finished passed. So does a passing
  // trial with an error: a verdict Gauge didn't accept.
  const errored =
    Boolean(error) ||
    trials.some((trial) => trial.passed && trial.error !== undefined);
  return {
    ...resultBase(job),
    agentVersion,
    // Gauge doesn't report local session cost, so this is the judge's spend.
    costUsd: sum(trials.map((trial) => trial.costUsd ?? 0)),
    passRate,
    status:
      !errored && passRate >= (job.target.spec.options.passRate ?? 1)
        ? "pass"
        : "fail",
    trials,
    ...(error ? { reason: error } : {}),
  };
};

/** Saves the eval sets, launches them, and merges sync errors into the outcome. */
const syncAndRun = async (
  cli: GaugeCli,
  pending: readonly Job[],
  input: GaugeEngineInput,
  run: Pick<RunContext, "budgetUsd" | "judge" | "runtimeImage" | "spent"> & {
    hosted: boolean;
  }
): Promise<RunOutcome> => {
  const { errors, launches, synced } = await syncEvalSets(
    cli,
    pending,
    input,
    run.hosted
  );
  input.onEvalSets?.(synced);
  const { hosted, ...rest } = run;
  const context: RunContext = {
    ...rest,
    cli,
    jobs: runJobs(pending, input),
    root: input.root,
  };
  const outcome = await (hosted ? runHosted : runLocal)(context, launches);
  for (const [key, message] of errors) {
    outcome.errors.set(key, message);
  }
  return outcome;
};

/**
 * Runs Gauge eval specs: saves each prompt as a tagged Gauge eval set, launches it, has
 * the judge grade each local run, and maps every run to a Copybook trial.
 * Skips, with a reason, when Gauge, Docker, or the judge isn't available.
 */
export const runGaugeEvals = async (
  targets: readonly GaugeTarget[],
  input: GaugeEngineInput,
  spent: { value: number }
): Promise<EvalResult[]> => {
  const settings = input.gauge ?? {};
  const command = settings.command ?? "gauge";
  const results: EvalResult[] = [];
  const emit = (result: EvalResult) => {
    results.push(result);
    input.onResult?.(result);
  };
  const jobs = selectJobs(targets, input.agents);
  if (jobs.length === 0) {
    return results;
  }

  const version = await gaugeVersion(command, input.root);
  if (!version) {
    for (const job of jobs) {
      emit(skipped(job, NOT_INSTALLED, ""));
    }
    return results;
  }
  const cli = createGaugeCli({ command, root: input.root, settings });
  const judge = settings.hosted ? undefined : resolveJudge(settings.judge);
  const versionOf = (job: Job) =>
    [
      `gauge ${version}`,
      job.target.spec.options.models?.join(",") || "default model",
      settings.hosted ? "hosted" : `judged by ${judge?.name}`,
      // The rendered prompt's hash doesn't cover the spec, so changed
      // criteria, repo, or inputs must invalidate the cache too.
      `spec ${specFingerprint(job.target.spec.options)}`,
    ].join(", ");

  const stop = await blocker(cli, settings, judge);
  if (stop) {
    for (const job of jobs) {
      emit(skipped(job, stop, versionOf(job)));
    }
    return results;
  }

  const { cached, pending } = await splitCached(jobs, input, versionOf);
  for (const result of cached) {
    emit(result);
  }
  if (input.budgetUsd !== undefined && spent.value >= input.budgetUsd) {
    for (const job of pending) {
      emit(skipped(job, "budget exhausted", versionOf(job)));
    }
    return results;
  }
  if (pending.length === 0) {
    return results;
  }

  const initProblem = await ensureWorkspace(cli, settings, input.root);
  if (initProblem) {
    for (const job of pending) {
      emit(skipped(job, initProblem, versionOf(job)));
    }
    return results;
  }

  const outcome = await syncAndRun(cli, pending, input, {
    ...(input.budgetUsd === undefined ? {} : { budgetUsd: input.budgetUsd }),
    hosted: settings.hosted === true,
    spent,
    ...(judge ? { judge } : {}),
    ...(settings.runtimeImage ? { runtimeImage: settings.runtimeImage } : {}),
  });
  for (const job of pending) {
    emit(toResult(job, outcome, versionOf(job)));
  }
  return results;
};
