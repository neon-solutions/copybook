import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { GaugeAgent } from "../define";
import type { AssertionOutcome, EvalTrial } from "../types";
import { agentFromGauge } from "./cases";
import type { GaugeCase, GaugeCaseSpec } from "./cases";
import type { GaugeCli } from "./cli";
import { analysisSubmission, judgePrompt, toVerdict } from "./judge";
import type { FrozenCriterion, Judge, Verdict } from "./judge";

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
  cli: GaugeCli;
  /** Case key → prompt id. */
  ids: ReadonlyMap<string, string>;
  jobs: ReadonlyMap<string, GaugeJob>;
  judge?: Judge;
  root: string;
  runtimeImage?: string;
  spent: { value: number };
}

/** Trials per job, and errors that stopped a job before any trial. */
export interface RunOutcome {
  errors: Map<string, string>;
  records: Map<string, TrialRecord[]>;
}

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

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const addRecord = (outcome: RunOutcome, key: string, record: TrialRecord) => {
  outcome.records.set(key, [...(outcome.records.get(key) ?? []), record]);
};

/** Marks every job in `item` as failed with `message`. */
const failCase = (
  context: RunContext,
  outcome: RunOutcome,
  item: GaugeCase,
  message: string
) => {
  const id = context.ids.get(item.key) ?? item.key;
  for (const { agent } of item.config.agents) {
    const name = agentFromGauge(agent);
    if (name) {
      outcome.errors.set(jobKey(id, name), message);
    }
  }
};

const jobFor = (context: RunContext, caseKey: string, gaugeAgent: string) => {
  const id = context.ids.get(caseKey);
  const agent = agentFromGauge(gaugeAgent);
  return id && agent ? context.jobs.get(jobKey(id, agent)) : undefined;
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

/** How long to let Gauge run `spec`: its sessions in waves of four, plus setup. */
export const timeoutFor = (
  spec: GaugeCaseSpec,
  timeoutOf: (item: GaugeCase) => number
) => {
  let sessions = 0;
  let longest = 0;
  for (const item of spec.cases) {
    sessions += item.config.agents.length * (item.config.sampleCount ?? 1);
    longest = Math.max(longest, timeoutOf(item));
  }
  return Math.ceil(sessions / CONCURRENCY) * longest + SETUP_MARGIN_MS;
};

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
      answer.verdict = toVerdict(run.answer, criteria);
      return answer;
    } catch (error) {
      answer.error = errorMessage(error);
    }
  }
  return answer;
};

/** Publishes the verdict so Gauge's own views show it. Returns a note on failure. */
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
    ? ""
    : `\nGauge didn't accept the analysis: ${saved.output.trim().slice(0, 500)}\n`;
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

  if (run.outcome !== "completed") {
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
  const prompt = judgePrompt({
    criteria,
    diff: diff.code === 0 ? diff.stdout : "",
    events: logs.code === 0 ? logs.stdout : "",
    outcome: `${run.outcome}, ended by ${run.endedBy}, ${run.turns ?? "?"} turns`,
    task: session.configuration?.case?.prompt ?? job.prompt,
  });
  const workdir = await mkdtemp(path.join(os.tmpdir(), "copybook-judge-"));
  try {
    const answer = await askJudge(judge, prompt, criteria, workdir);
    context.spent.value += answer.costUsd;
    const note = answer.verdict
      ? await saveAnalysis(
          context,
          run,
          answer.verdict,
          session.attempt ?? 1,
          workdir
        )
      : "";
    const summary = answer.verdict
      ? describeVerdict(answer.verdict, criteria)
      : `none: ${answer.error}`;
    await writeTranscript(
      context.root,
      job,
      run.sample,
      `${header}${note}\n## Verdict (${judge.name})\n${summary}\n\n## Judge output\n${answer.raw}\n\n## Transcript events\n${logs.stdout}`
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

/** Runs the cases in local Docker, one batch per spec, then judges each run. */
export const runLocal = async (
  context: RunContext,
  specs: readonly GaugeCaseSpec[],
  timeoutOf: (item: GaugeCase) => number
): Promise<RunOutcome> => {
  const outcome: RunOutcome = { errors: new Map(), records: new Map() };
  const tmp = await mkdtemp(path.join(os.tmpdir(), "copybook-gauge-"));
  try {
    for (const [index, spec] of specs.entries()) {
      const file = path.join(tmp, `cases-${index + 1}.json`);
      await writeFile(file, JSON.stringify(spec, null, 2));
      const image = context.runtimeImage
        ? ["--runtime-image", context.runtimeImage]
        : [];
      let batch: LocalBatch | undefined;
      try {
        batch = await context.cli.json<LocalBatch>(
          ["run", "--apply", file, "--yes", ...image],
          { timeoutMs: timeoutFor(spec, timeoutOf) }
        );
      } catch (error) {
        // A killed batch can leave sessions behind; Gauge keeps the evidence.
        await context.cli.run(["cleanup"]);
        for (const item of spec.cases) {
          failCase(context, outcome, item, errorMessage(error));
        }
      }
      for (const run of batch?.runs ?? []) {
        const job = jobFor(context, run.case, run.agent);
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
  } finally {
    await rm(tmp, { force: true, recursive: true });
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

/** Runs one hosted request for `item` and records its runs. */
const runHostedCase = async (
  context: RunContext,
  outcome: RunOutcome,
  item: GaugeCase,
  file: string,
  timeoutMs: number
) => {
  const launch = await context.cli.json<{ runRequestId?: string }>([
    "run",
    "--apply",
    file,
    "--yes",
  ]);
  if (!launch.runRequestId) {
    failCase(
      context,
      outcome,
      item,
      "Hosted Gauge didn't start a run request."
    );
    return;
  }
  const request = await context.cli.json<HostedRequest>(
    ["run", "wait", launch.runRequestId],
    { timeoutMs }
  );
  const samples = new Map<string, number>();
  for (const run of request.batches.flatMap((batch) => batch.runs)) {
    const job = jobFor(context, item.key, run.agent);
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
    failCase(context, outcome, item, request.error);
  }
};

/**
 * Hosted Gauge judges runs itself. Each case gets its own request, because
 * hosted runs don't name the case they came from.
 */
export const runHosted = async (
  context: RunContext,
  specs: readonly GaugeCaseSpec[],
  timeoutOf: (item: GaugeCase) => number
): Promise<RunOutcome> => {
  const outcome: RunOutcome = { errors: new Map(), records: new Map() };
  const tmp = await mkdtemp(path.join(os.tmpdir(), "copybook-gauge-"));
  try {
    for (const item of specs.flatMap((spec) => spec.cases)) {
      const spec: GaugeCaseSpec = { cases: [item], version: 2 };
      const file = path.join(tmp, `${item.key}.json`);
      await writeFile(file, JSON.stringify(spec));
      await runHostedCase(
        context,
        outcome,
        item,
        file,
        timeoutFor(spec, timeoutOf)
      ).catch((error: unknown) => {
        failCase(context, outcome, item, errorMessage(error));
      });
    }
  } finally {
    await rm(tmp, { force: true, recursive: true });
  }
  return outcome;
};

/* oxlint-enable no-await-in-loop */
