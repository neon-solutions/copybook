import { renderExample, toText } from "@copybook/core";
import type { ParamsShape } from "@copybook/core";

import type { GaugeAgent, GaugeEvalOptions } from "../define";
import { findCached, readHistory } from "../history";
import type { EvalResult, EvalTrial } from "../types";
import { buildCaseSpecs } from "./cases";
import type { GaugeCase } from "./cases";
import {
  createGaugeCli,
  gaugeVersion,
  hasGaugeWorkspace,
  localRuntimeProblem,
} from "./cli";
import type { GaugeCli, GaugeSettings } from "./cli";
import { resolveJudge } from "./judge";
import type { Judge } from "./judge";
import { jobKey, runHosted, runLocal } from "./runs";
import type { GaugeJob, RunContext, RunOutcome } from "./runs";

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
    return;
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

/** Gauge cases for the pending jobs, one per prompt with all its agents. */
const casesFor = (pending: readonly Job[], input: GaugeEngineInput) => {
  const byTarget = new Map<
    string,
    { agents: GaugeAgent[]; target: GaugeTarget }
  >();
  for (const job of pending) {
    const entry = byTarget.get(job.target.spec.id) ?? {
      agents: [],
      target: job.target,
    };
    entry.agents.push(job.agent);
    byTarget.set(job.target.spec.id, entry);
  }
  return buildCaseSpecs(
    [...byTarget.values()].map(({ agents, target }) => ({
      agents,
      id: target.spec.id,
      options: target.spec.options,
      prompt: renderPrompt(target, input),
      trials: input.trials ?? target.spec.options.trials ?? 1,
    }))
  );
};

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
  return {
    ...resultBase(job),
    agentVersion,
    // Gauge doesn't report local session cost, so this is the judge's spend.
    costUsd: sum(trials.map((trial) => trial.costUsd ?? 0)),
    passRate,
    status:
      passRate >= (job.target.spec.options.passRate ?? 1) ? "pass" : "fail",
    trials,
    ...(error ? { reason: error } : {}),
  };
};

/**
 * Runs Gauge eval specs: renders each prompt, hands the cases to Gauge, has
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

  const { ids, specs } = casesFor(pending, input);
  const context: RunContext = {
    cli,
    ids,
    jobs: runJobs(pending, input),
    root: input.root,
    spent,
    ...(judge ? { judge } : {}),
    ...(settings.runtimeImage ? { runtimeImage: settings.runtimeImage } : {}),
  };
  const timeoutOf = (item: GaugeCase) =>
    targets.find((target) => target.spec.id === ids.get(item.key))?.spec.options
      .timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outcome = await (settings.hosted ? runHosted : runLocal)(
    context,
    specs,
    timeoutOf
  );
  for (const job of pending) {
    emit(toResult(job, outcome, versionOf(job)));
  }
  return results;
};
