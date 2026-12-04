import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { GaugeAgent } from "../define";
import type { AssertionOutcome, EvalTrial } from "../types";
import { failure, parseJsonOutput } from "./cli";
import type { GaugeCli } from "./cli";
import { agentFromGauge } from "./eval-sets";
import {
  analysisSubmission,
  evidenceRefs,
  judgePrompt,
  toVerdict,
} from "./judge";
import type { EvidenceRefs, FrozenCriterion, Judge, Verdict } from "./judge";

/** One prompt × agent the engine runs. */
export interface GaugeJob {
  agent: GaugeAgent;
  criteria: readonly { name: string; rubric: string }[];
  id: string;
  /** The rendered prompt, used when Gauge's frozen copy can't be read. */
  prompt: string;
  timeoutMs: number;
}

export interface TrialRecord {
  sample: number;
  trial: EvalTrial;
}

export interface RunContext {
  /** Stop starting launches once `spent` reaches this. */
  budgetUsd?: number;
  cli: GaugeCli;
  jobs: ReadonlyMap<string, GaugeJob>;
  judge?: Judge;
  root: string;
  runtimeImage?: string;
  spent: { value: number };
}

/** One saved Gauge eval set to launch, for the agents that still need a run. */
export interface EvalLaunch {
  agents: readonly { agent: GaugeAgent; models: readonly string[] }[];
  /** The Gauge eval set id. */
  evalId: string;
  /** The Copybook prompt id. */
  id: string;
  /** `gauge.json` inputs to attach. Local only: hosted saved evals take none. */
  inputs: readonly string[];
  /** Sessions per agent for this launch. */
  samples: number;
  timeoutMs: number;
}

/**
 * Trials per job, errors that stopped a job before any trial, and jobs
 * skipped before launch, such as an agent with no login on this machine.
 */
export interface RunOutcome {
  errors: Map<string, string>;
  records: Map<string, TrialRecord[]>;
  skips: Map<string, string>;
}

const emptyOutcome = (): RunOutcome => ({
  errors: new Map(),
  records: new Map(),
  skips: new Map(),
});

interface LocalRunSummary {
  agent: string;
  case: string;
  detail?: string;
  endedBy: string;
  id: string;
  model: string;
  outcome: string;
  sample: number;
  turns: number | null;
}

interface LocalBatch {
  batchId: string;
  runs: LocalRunSummary[];
}

interface LocalSession {
  attempt?: number;
  configuration?: {
    case?: { criteria?: FrozenCriterion[] | null; prompt?: string };
  };
  durationMs?: number | null;
}

interface HostedRun {
  agent: string;
  criterionResults: {
    name: string;
    passed: boolean | null;
    reasoning: string | null;
  }[];
  id: string;
  result: string;
  status: string;
}

interface HostedRequest {
  batches: { id: string; runs: HostedRun[] }[];
  error?: string | null;
}

/** Gauge runs up to four local sessions at once. */
const CONCURRENCY = 4;
const SETUP_MARGIN_MS = 10 * 60_000;
const JUDGE_TIMEOUT_MS = 5 * 60_000;
const JUDGE_ATTEMPTS = 2;

export const jobKey = (id: string, agent: string) => `${id}\u0000${agent}`;

const isTimeout = (endedBy: string) => /timeout|deadline/iu.test(endedBy);

/**
 * Gauge stops a local session when the agent asks a question, since no one
 * can answer it. The agent worked up to that point, and asking can be what
 * the prompt led it to do, so the session is judged like a finished one.
 */
const askedQuestion = (run: LocalRunSummary) =>
  run.outcome === "canceled" && /asked a question/iu.test(run.detail ?? "");

const judgeable = (run: LocalRunSummary) =>
  run.outcome === "completed" || askedQuestion(run);

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const addRecord = (outcome: RunOutcome, key: string, record: TrialRecord) => {
  outcome.records.set(key, [...(outcome.records.get(key) ?? []), record]);
};

/** Marks every agent in `launch` as failed with `message`. */
const failLaunch = (
  outcome: RunOutcome,
  launch: EvalLaunch,
  message: string
) => {
  for (const { agent } of launch.agents) {
    outcome.errors.set(jobKey(launch.id, agent), message);
  }
};

const overBudget = (context: RunContext) =>
  context.budgetUsd !== undefined && context.spent.value >= context.budgetUsd;

const jobFor = (
  context: RunContext,
  launch: EvalLaunch,
  gaugeAgent: string
) => {
  const agent = agentFromGauge(gaugeAgent);
  return agent ? context.jobs.get(jobKey(launch.id, agent)) : undefined;
};

const writeTranscript = async (
  root: string,
  job: GaugeJob,
  sample: number,
  content: string
) => {
  const directory = path.join(root, ".copybook", "results", "evals", job.id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, `gauge-${job.agent}-${sample}.log`),
    content
  );
};

/** How long to let Gauge run a launch: its sessions in waves of four, plus setup. */
export const timeoutFor = (launch: EvalLaunch) =>
  Math.ceil((launch.agents.length * launch.samples) / CONCURRENCY) *
    launch.timeoutMs +
  SETUP_MARGIN_MS;

/** `gauge run --eval` flags for the agents, samples, and inputs of this launch. */
const launchFlags = (launch: EvalLaunch, local: boolean) => [
  "run",
  "--eval",
  launch.evalId,
  "--yes",
  ...launch.agents.flatMap(({ agent, models }) => [
    "--agent",
    models.length > 0 ? `${agent}:${models.join(",")}` : agent,
  ]),
  "--samples",
  String(launch.samples),
  ...(local ? launch.inputs.flatMap((input) => ["--input", input]) : []),
];

const criterionName = (criteria: readonly FrozenCriterion[], id: string) =>
  criteria.find((criterion) => criterion.id === id)?.name ?? id;

const describeVerdict = (
  verdict: Verdict,
  criteria: readonly FrozenCriterion[]
) =>
  verdict.criteria
    .map(
      (item) =>
        `${item.outcome} ${criterionName(criteria, item.criterionId)}: ${item.reasoning}`
    )
    .join("\n");

const verdictAssertions = (
  verdict: Verdict,
  criteria: readonly FrozenCriterion[]
): AssertionOutcome[] =>
  verdict.criteria.map((item) => ({
    message:
      item.outcome === "UNASSESSABLE"
        ? `unassessable: ${item.reasoning}`
        : item.reasoning,
    name: criterionName(criteria, item.criterionId),
    passed: item.outcome === "PASS",
  }));

/* oxlint-disable no-await-in-loop -- Gauge already runs sessions in
   parallel; batches and judges run one at a time so the budget and the
   machine aren't overwhelmed. */

interface JudgeAnswer {
  costUsd: number;
  error: string;
  raw: string;
  verdict?: Verdict;
}

/** Asks the judge, retrying once when its answer doesn't parse. */
const askJudge = async (
  judge: Judge,
  prompt: string,
  criteria: readonly FrozenCriterion[],
  refs: EvidenceRefs,
  cwd: string
): Promise<JudgeAnswer> => {
  const answer: JudgeAnswer = { costUsd: 0, error: "", raw: "" };
  for (let attempt = 1; attempt <= JUDGE_ATTEMPTS; attempt += 1) {
    const run = await judge.run({ cwd, prompt, timeoutMs: JUDGE_TIMEOUT_MS });
    answer.costUsd += run.costUsd ?? 0;
    answer.raw = run.raw;
    if (run.error) {
      answer.error = run.error;
      continue;
    }
    try {
      answer.verdict = toVerdict(run.answer, criteria, refs);
      return answer;
    } catch (error) {
      answer.error = errorMessage(error);
    }
  }
  return answer;
};

/**
 * Publishes the verdict so Gauge's own views show it. Returns Gauge's
 * message when it rejects the analysis.
 */
const saveAnalysis = async (
  context: RunContext,
  run: LocalRunSummary,
  verdict: Verdict,
  attempt: number,
  cwd: string
) => {
  const file = path.join(cwd, "analysis.json");
  const judge = context.judge as Judge;
  await writeFile(
    file,
    JSON.stringify(analysisSubmission(verdict, judge, attempt), null, 2)
  );
  const saved = await context.cli.run([
    "run",
    "analysis",
    "save",
    run.id,
    "--file",
    file,
  ]);
  return saved.code === 0
    ? undefined
    : `Gauge didn't accept the verdict, so Gauge's own views won't show it: ${saved.output.trim().slice(0, 500)}`;
};

const frozenCriteria = (job: GaugeJob, session: LocalSession) =>
  session.configuration?.case?.criteria ??
  job.criteria.map((criterion, index) => ({
    ...criterion,
    id: `criterion-${index + 1}`,
  }));

/** Grades one finished local run and saves the verdict back into Gauge. */
const judgeLocalRun = async (
  context: RunContext,
  job: GaugeJob,
  run: LocalRunSummary
): Promise<EvalTrial> => {
  const { cli } = context;
  const judge = context.judge as Judge;
  const session = await cli
    .json<LocalSession>(["run", "get", run.id])
    .catch((): LocalSession => ({}));
  const criteria = frozenCriteria(job, session);
  const base = {
    agentExitCode: null,
    calls: [],
    durationMs: session.durationMs ?? 0,
    gaugeRunId: run.id,
    timedOut: isTimeout(run.endedBy),
    trial: run.sample,
    ...(run.turns === null ? {} : { turns: run.turns }),
  };
  const header = `gauge run ${run.id} · ${run.agent} ${run.model} · sample ${run.sample} · ${run.outcome} (${run.endedBy})${run.detail ? `\n${run.detail}` : ""}\n`;

  if (!judgeable(run)) {
    await writeTranscript(context.root, job, run.sample, header);
    return {
      ...base,
      assertions: criteria.map((criterion) => ({
        message: "not judged: the session didn't complete",
        name: criterion.name,
        passed: false,
      })),
      error: `Gauge session ${run.outcome} (${run.endedBy})${run.detail ? `: ${run.detail}` : ""}`,
      passed: false,
    };
  }

  const [logs, diff] = await Promise.all([
    cli.run(["run", "get", run.id, "--logs"]),
    cli.run(["run", "diff", run.id]),
  ]);
  const events = logs.code === 0 ? logs.stdout : "";
  const changes = diff.code === 0 ? diff.stdout : "";
  const prompt = judgePrompt({
    criteria,
    diff: changes,
    events,
    outcome: `${run.outcome}, ended by ${run.endedBy}${run.detail ? ` (${run.detail})` : ""}, ${run.turns ?? "?"} turns`,
    task: session.configuration?.case?.prompt ?? job.prompt,
  });
  const workdir = await mkdtemp(path.join(os.tmpdir(), "copybook-judge-"));
  try {
    const answer = await askJudge(
      judge,
      prompt,
      criteria,
      evidenceRefs(events, changes),
      workdir
    );
    context.spent.value += answer.costUsd;
    const rejected = answer.verdict
      ? await saveAnalysis(
          context,
          run,
          answer.verdict,
          session.attempt ?? 1,
          workdir
        )
      : undefined;
    const summary = answer.verdict
      ? describeVerdict(answer.verdict, criteria)
      : `none: ${answer.error}`;
    await writeTranscript(
      context.root,
      job,
      run.sample,
      `${header}${rejected ? `\n${rejected}\n` : ""}\n## Verdict (${judge.name})\n${summary}\n\n## Judge output\n${answer.raw}\n\n## Transcript events\n${logs.stdout}`
    );
    const cost = answer.costUsd > 0 ? { costUsd: answer.costUsd } : {};
    if (!answer.verdict) {
      return {
        ...base,
        ...cost,
        assertions: [],
        error: `The judge couldn't grade this run: ${answer.error}`,
        passed: false,
      };
    }
    const assertions = verdictAssertions(answer.verdict, criteria);
    return {
      ...base,
      ...cost,
      assertions,
      passed: assertions.every((assertion) => assertion.passed),
      // The verdict stands, but the run fails until Gauge has it too.
      ...(rejected ? { error: rejected } : {}),
    };
  } finally {
    await rm(workdir, { force: true, recursive: true });
  }
};

const crashedTrial = (run: { id: string; sample: number }, error: unknown) => ({
  agentExitCode: null,
  assertions: [],
  calls: [],
  durationMs: 0,
  error: errorMessage(error),
  gaugeRunId: run.id,
  passed: false,
  timedOut: false,
  trial: run.sample,
});

interface DryRun {
  credentials?: { agent: string; problem?: string; ready?: boolean }[];
}

/**
 * The launch without agents that have no login on this machine, which are
 * skipped with Gauge's fix. Gauge's dry run checks logins without starting
 * a session; if it can't run, the launch goes ahead and reports the problem.
 */
const withLogins = async (
  context: RunContext,
  outcome: RunOutcome,
  launch: EvalLaunch,
  flags: readonly string[]
): Promise<EvalLaunch> => {
  let plan: DryRun;
  try {
    plan = await context.cli.json<DryRun>([...flags, "--dry-run"]);
  } catch {
    return launch;
  }
  const missing = new Map<GaugeAgent, string>();
  for (const credential of plan.credentials ?? []) {
    const agent = agentFromGauge(credential.agent);
    if (agent && credential.ready === false && !missing.has(agent)) {
      missing.set(
        agent,
        credential.problem ?? `Gauge found no login for ${agent}.`
      );
    }
  }
  for (const [agent, problem] of missing) {
    outcome.skips.set(jobKey(launch.id, agent), problem);
  }
  return {
    ...launch,
    agents: launch.agents.filter(({ agent }) => !missing.has(agent)),
  };
};

/**
 * Runs one local batch. Gauge exits non-zero when a session doesn't finish,
 * such as one stopped because the agent asked a question, but it still
 * prints the batch, so those runs are kept. Throws only when there's no batch.
 */
const launchBatch = async (
  context: RunContext,
  flags: readonly string[],
  timeoutMs: number
): Promise<LocalBatch> => {
  const args = [...flags, "-o", "json"];
  const result = await context.cli.run(args, { timeoutMs });
  if (!result.timedOut) {
    try {
      const batch = parseJsonOutput<LocalBatch>(result.stdout);
      if (Array.isArray(batch.runs)) {
        return batch;
      }
    } catch {
      // Gauge printed no batch; report its error below.
    }
  }
  throw failure(args, result);
};

/** Launches each eval set in local Docker, one at a time, then judges each run. */
export const runLocal = async (
  context: RunContext,
  launches: readonly EvalLaunch[]
): Promise<RunOutcome> => {
  const outcome = emptyOutcome();
  const image = context.runtimeImage
    ? ["--runtime-image", context.runtimeImage]
    : [];
  for (const planned of launches) {
    if (overBudget(context)) {
      failLaunch(outcome, planned, "budget exhausted before this prompt ran");
      continue;
    }
    const launch = await withLogins(context, outcome, planned, [
      ...launchFlags(planned, true),
      ...image,
    ]);
    if (launch.agents.length === 0) {
      continue;
    }
    let batch: LocalBatch | undefined;
    try {
      batch = await launchBatch(
        context,
        [...launchFlags(launch, true), ...image],
        timeoutFor(launch)
      );
    } catch (error) {
      // A killed batch can leave sessions behind; Gauge keeps the evidence.
      await context.cli.run(["cleanup"]);
      failLaunch(outcome, launch, errorMessage(error));
    }
    for (const run of batch?.runs ?? []) {
      const job = jobFor(context, launch, run.agent);
      if (job) {
        const trial = await judgeLocalRun(context, job, run).catch(
          (error: unknown) => crashedTrial(run, error)
        );
        addRecord(outcome, jobKey(job.id, job.agent), {
          sample: run.sample,
          trial,
        });
      }
    }
  }
  return outcome;
};

const hostedTrial = (run: HostedRun, sample: number): EvalTrial => {
  const assertions = run.criterionResults.map((criterion) => ({
    message: criterion.reasoning ?? "",
    name: criterion.name,
    passed: criterion.passed === true,
  }));
  const judged = run.result === "PASSED" || run.result === "QUALITY_FAILED";
  return {
    agentExitCode: null,
    assertions,
    calls: [],
    durationMs: 0,
    gaugeRunId: run.id,
    passed:
      run.result === "PASSED" &&
      assertions.every((assertion) => assertion.passed),
    timedOut: false,
    trial: sample,
    ...(judged
      ? {}
      : { error: `Hosted Gauge result ${run.result} (${run.status})` }),
  };
};

/** Launches one eval set on hosted Gauge and records its runs. */
const runHostedLaunch = async (
  context: RunContext,
  outcome: RunOutcome,
  launch: EvalLaunch
) => {
  const started = await context.cli.json<{ runRequestId?: string }>(
    launchFlags(launch, false)
  );
  if (!started.runRequestId) {
    failLaunch(outcome, launch, "Hosted Gauge didn't start a run request.");
    return;
  }
  const request = await context.cli.json<HostedRequest>(
    ["run", "wait", started.runRequestId],
    { timeoutMs: timeoutFor(launch) }
  );
  const samples = new Map<string, number>();
  for (const run of request.batches.flatMap((batch) => batch.runs)) {
    const job = jobFor(context, launch, run.agent);
    if (job) {
      const sample = (samples.get(job.agent) ?? 0) + 1;
      samples.set(job.agent, sample);
      const trial = hostedTrial(run, sample);
      await writeTranscript(
        context.root,
        job,
        sample,
        `gauge run ${run.id} (hosted) · ${run.agent} · ${run.result}\n\n${trial.assertions
          .map(
            (assertion) =>
              `${assertion.passed ? "PASS" : "FAIL"} ${assertion.name}: ${assertion.message ?? ""}`
          )
          .join("\n")}\n`
      );
      addRecord(outcome, jobKey(job.id, job.agent), { sample, trial });
    }
  }
  if (request.error) {
    failLaunch(outcome, launch, request.error);
  }
};

/** Hosted Gauge judges runs itself. */
export const runHosted = async (
  context: RunContext,
  launches: readonly EvalLaunch[]
): Promise<RunOutcome> => {
  const outcome = emptyOutcome();
  for (const launch of launches) {
    if (overBudget(context)) {
      failLaunch(outcome, launch, "budget exhausted before this prompt ran");
      continue;
    }
    await runHostedLaunch(context, outcome, launch).catch((error: unknown) => {
      failLaunch(outcome, launch, errorMessage(error));
    });
  }
  return outcome;
};

/* oxlint-enable no-await-in-loop */
