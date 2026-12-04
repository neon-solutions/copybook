import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { definePrompt, p } from "@copybook/core";
import type { ParamsShape } from "@copybook/core";
import { beforeAll, describe, expect, it } from "vitest";

import { selectSpecs } from "../src/commands/eval";
import { defineEval } from "../src/eval/define";
import type { EvalSpec, GaugeEvalOptions } from "../src/eval/define";
import { hostedProblem, parseJsonOutput } from "../src/eval/gauge/cli";
import type { GaugeCli } from "../src/eval/gauge/cli";
import {
  editFlags,
  evalSetName,
  evalSetSpec,
  evalSetTags,
  ownsEvalSet,
} from "../src/eval/gauge/eval-sets";
import type { SavedEvalSet } from "../src/eval/gauge/eval-sets";
import {
  claudeFailure,
  codexFailure,
  evidenceRefs,
  toVerdict,
} from "../src/eval/gauge/judge";
import type { Judge } from "../src/eval/gauge/judge";
import { appendHistory } from "../src/eval/history";
import { formatEvalResult } from "../src/eval/reporters";
import { runEvals } from "../src/eval/runner";
import type { EvalRunOptions, EvalTarget } from "../src/eval/runner";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "gauge");

const prompt = definePrompt({
  id: "console.create-project.agent",
  params: { projectId: p.string().example("proj-1") },
  placements: ["console/create-project/done"],
  template: (t, { projectId }) =>
    t`Set up Acme project ${projectId}, then deploy it.`,
  title: "Set up Acme",
});

const criteria = [
  { name: "Installs the CLI", rubric: "Installs acme or uses npx acme." },
  { name: "Deploys", rubric: "Runs acme deploy and reports the URL." },
];

const gaugeTarget = (
  overrides: Partial<GaugeEvalOptions<ParamsShape>> = {}
): EvalTarget => ({
  contentHash: "hash-1",
  definition: prompt,
  spec: defineEval(prompt, {
    agents: ["claude-code", "codex"],
    criteria,
    engine: "gauge",
    params: () => ({ projectId: "proj-9" }),
    passRate: 0.5,
    trials: 2,
    ...overrides,
  } as Parameters<typeof defineEval>[1]),
});

interface FakeGauge {
  /** Every call, one JSON array of args per line. */
  calls: () => Promise<string[][]>;
  command: string;
  root: string;
  state: string;
}

/**
 * A stand-in for the `gauge` CLI. It answers the commands the engine calls
 * with Gauge's documented output, and records each call.
 */
const fakeGauge = async ({
  askQuestion = false,
  failSessions = false,
  hostedError = null,
  hostedLogin = true,
  launchFails = false,
  missingLogins = [],
  rejectAnalysis = false,
  runtime = "runtime-ready.json",
}: {
  /** Each session stops because the agent asked a question, and the launch exits 1. */
  askQuestion?: boolean;
  /** Each session fails, and the launch exits 1, as Gauge does. */
  failSessions?: boolean;
  hostedError?: string | null;
  /** Whether `gauge auth status` says you're signed in to Gauge. */
  hostedLogin?: boolean;
  /** The launch prints only an error, with no batch. */
  launchFails?: boolean;
  /** Gauge agent names, such as CLAUDE_CODE, whose dry run reports no login. */
  missingLogins?: string[];
  /** Reject every analysis, as if Gauge's contract had changed. */
  rejectAnalysis?: boolean;
  runtime?: string;
} = {}): Promise<FakeGauge> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "copybook-fake-gauge-"));
  const root = path.join(dir, "project");
  const state = path.join(dir, "state");
  await mkdir(root, { recursive: true });
  await mkdir(state, { recursive: true });
  const inspect = await readFile(path.join(FIXTURES, runtime), "utf-8");
  await writeFile(path.join(state, "inspect.json"), inspect);
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const state = ${JSON.stringify(state)};
const askQuestion = ${JSON.stringify(askQuestion)};
const failSessions = ${JSON.stringify(failSessions)};
const hostedError = ${JSON.stringify(hostedError)};
const hostedLogin = ${JSON.stringify(hostedLogin)};
const launchFails = ${JSON.stringify(launchFails)};
const missingLogins = ${JSON.stringify(missingLogins)};
const rejectAnalysis = ${JSON.stringify(rejectAnalysis)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, "calls.log"), JSON.stringify(args) + "\\n");
const out = (value) => process.stdout.write(JSON.stringify(value, null, 2));
const has = (...words) => words.every((word, index) => args[index] === word);
if (args[0] === "--version") { process.stdout.write("0.35.0\\n"); process.exit(0); }
if (has("local", "runtime", "inspect")) {
  const inspection = fs.readFileSync(path.join(state, "inspect.json"), "utf-8");
  process.stdout.write(inspection);
  process.exit(JSON.parse(inspection).ready ? 0 : 1);
}
if (has("init")) {
  fs.mkdirSync(path.join(process.cwd(), ".gauge"), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), ".gauge", "config.json"), "{}");
  process.exit(0);
}
if (has("cleanup")) process.exit(0);
if (has("auth", "status")) {
  if (hostedLogin) { out({ user: { email: "dev@example.com" } }); process.exit(0); }
  // Like Gauge, the JSON error goes to stderr.
  process.stderr.write(JSON.stringify({ error: { code: "unauthorized", message: "Not logged in. Run \`gauge auth login\` or set GAUGE_API_TOKEN." } }, null, 2));
  process.exit(1);
}
const hosted = args.includes("--hosted");
const values = (name) => args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []));
const value = (name) => values(name)[0];
const AGENTS = { "claude-code": "CLAUDE_CODE", codex: "CODEX_CLI", opencode: "OPENCODE", pi: "PI" };
const parseAgent = (flag) => { const [name, models] = flag.split(":"); return { agent: AGENTS[name] ?? name, models: models ? models.split(",") : [] }; };
const evalsFile = path.join(state, "evals.json");
const readEvals = () => (fs.existsSync(evalsFile) ? JSON.parse(fs.readFileSync(evalsFile, "utf-8")) : []);
const writeEvals = (evals) => fs.writeFileSync(evalsFile, JSON.stringify(evals, null, 2));
const applyFlags = (set) => {
  if (value("--name")) set.name = value("--name");
  if (value("--file")) set.promptText = fs.readFileSync(value("--file"), "utf-8");
  if (value("--criteria-file")) {
    const list = JSON.parse(fs.readFileSync(value("--criteria-file"), "utf-8"));
    let next = (set.criteria ?? []).length;
    set.criteria = list.map((criterion) => ({ ...criterion, id: criterion.id ?? "cr_" + (next += 1) }));
  }
  if (values("--agent").length) set.agents = values("--agent").map(parseAgent);
  if (value("--samples")) set.sampleCount = Number(value("--samples"));
  if (values("--tag").length) set.tags = values("--tag");
  if (value("--repo")) set.repoUrl = value("--repo");
  if (value("--ref")) set.repoRef = value("--ref");
  if (value("--journey")) {
    if (!hosted) { out({ error: { code: "usage", message: "Agent journeys require hosted evals; pass --hosted" } }); process.exit(2); }
    const JOURNEYS = { onboarding: "Onboarding", "activation-cross-sell": "Activation / Cross-sell" };
    set.journey = { id: "j_" + value("--journey"), name: JOURNEYS[value("--journey")] ?? value("--journey") };
  }
  return set;
};
if (has("eval", "list")) { out(hosted ? { items: readEvals() } : readEvals()); process.exit(0); }
if (has("eval", "create")) {
  const evals = readEvals();
  const set = applyFlags({ agents: [], criteria: [], id: "ev_" + (evals.length + 1), journey: null, repoRef: null, repoUrl: null, revision: 1, sampleCount: 1, tags: [] });
  evals.push(set); writeEvals(evals); out(set); process.exit(0);
}
if (has("eval", "edit")) {
  const evals = readEvals();
  const set = evals.find((item) => item.id === args[2]);
  applyFlags(set); set.revision += 1; writeEvals(evals); out(set); process.exit(0);
}
const launch = () => {
  const set = readEvals().find((item) => item.id === value("--eval"));
  const agents = values("--agent").length ? values("--agent").map(parseAgent) : set.agents;
  const samples = Number(value("--samples") ?? set.sampleCount);
  fs.writeFileSync(path.join(state, "launch.json"), JSON.stringify({ agents, args, samples, set }));
  return { agents, samples, set };
};
if (has("run", "--eval") && args.includes("--dry-run")) {
  const agents = values("--agent").map(parseAgent);
  out({ mode: "local", credentials: agents.map(({ agent }) => missingLogins.includes(agent)
    ? { agent, model: "default", ready: false, problem: "No " + agent + " login found on this machine. Fix: log in, or set its API key." }
    : { agent, model: "default", ready: true }) });
  process.exit(0);
}
if (has("run", "--eval") && hosted) {
  launch();
  out({ createdRuns: 1, requestedRuns: 1, runIds: [], runRequestId: "req_1" });
  process.exit(0);
}
if (has("run", "wait")) {
  const { agents, set } = JSON.parse(fs.readFileSync(path.join(state, "launch.json"), "utf-8"));
  const runs = agents.map(({ agent }, index) => ({
    agent, batchId: "b_1", criterionResults: set.criteria.map((criterion) => ({
      criterionId: criterion.id, name: criterion.name, passed: index === 0, reasoning: "hosted judge",
    })),
    id: "hr_" + index, judge: { status: "COMPLETED" }, model: "default",
    result: index === 0 ? "PASSED" : "QUALITY_FAILED", status: "COMPLETED",
  }));
  out({ batches: [{ id: "b_1", runs }], error: hostedError, id: "req_1", result: "QUALITY_FAILED", settled: true, status: "COMPLETED" });
  process.exit(0);
}
if (has("run", "--eval")) {
  if (launchFails) {
    process.stderr.write(JSON.stringify({ error: { code: "usage", message: "Gauge couldn't start the batch." } }, null, 2));
    process.exit(2);
  }
  const { agents, samples, set } = launch();
  const ending = failSessions
    ? { endedBy: "error", outcome: "failed", detail: "Claude Code needs a login." }
    : askQuestion
      ? { endedBy: "supervisor_stop", outcome: "canceled", detail: "Stopped: the agent asked a question, and local runs have no user to answer it" }
      : { endedBy: "supervisor_finish", outcome: "completed" };
  const runs = [];
  for (const { agent } of agents) {
    for (let sample = 1; sample <= samples; sample += 1) {
      const id = "r_" + runs.length;
      fs.writeFileSync(path.join(state, id + ".json"), JSON.stringify({ attempt: 1, configuration: { case: { criteria: set.criteria, prompt: set.promptText } }, durationMs: 4200, id }));
      runs.push({ agent, case: "eval-1", id, model: "default", sample, turns: 7, ...ending });
    }
  }
  // Like Gauge, print the batch, and exit 1 when a session didn't finish.
  process.stderr.write("Batch b_local\\nStatus: gauge run status --batch b_local --local\\n");
  out({ batchId: "b_local", next: "analyze", runs });
  process.exit(ending.outcome === "completed" ? 0 : 1);
}
if (has("run", "get") && args.includes("--logs")) {
  process.stdout.write(JSON.stringify({ observedAt: "now", payload: { type: "command", text: "acme deploy" }, seq: 3, turn: 2 }) + "\\n");
  process.exit(0);
}
if (has("run", "get")) { process.stdout.write(fs.readFileSync(path.join(state, args[2] + ".json"), "utf-8")); process.exit(0); }
if (has("run", "diff")) { process.stdout.write("diff --git a/acme.ts b/acme.ts\\n+export default {};\\n"); process.exit(0); }
if (has("run", "analysis", "save")) {
  // Gauge 0.36's rules: a PASS or FAIL cites evidence it recorded, and a
  // partial or unassessable analysis states its limitation.
  const analysis = JSON.parse(fs.readFileSync(args[args.indexOf("--file") + 1], "utf-8"));
  const problems = rejectAnalysis ? ["Gauge rejects every analysis today"] : [];
  if (analysis.assessability !== "ASSESSED" && !analysis.limitation) problems.push("limitation: Partial or unassessable analysis needs a limitation");
  analysis.criteria.forEach((criterion, index) => {
    if (criterion.outcome !== "UNASSESSABLE" && criterion.evidence.length === 0) problems.push("criteria." + index + ".evidence: A criterion verdict needs evidence");
    for (const item of criterion.evidence) {
      if (item.kind === "trace" && item.seq !== 3) problems.push("Evidence sequence " + item.seq + " does not exist in session/events.ndjson.");
      if (item.kind === "diff" && item.path !== "acme.ts") problems.push("Diff evidence path " + item.path + " does not appear in this attempt's diff.patch.");
    }
  });
  if (problems.length) { process.stderr.write("error: Invalid analysis: " + problems.join("; ")); process.exit(1); }
  fs.writeFileSync(path.join(state, "analysis-" + args[3] + ".json"), JSON.stringify(analysis));
  process.exit(0);
}
process.stderr.write("fake gauge: unknown command " + args.join(" "));
process.exit(2);
`;
  const command = path.join(dir, "gauge");
  await writeFile(command, script);
  await chmod(command, 0o755);
  return {
    calls: async () => {
      const log = await readFile(path.join(state, "calls.log"), "utf-8").catch(
        () => ""
      );
      return log
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    },
    command,
    root,
    state,
  };
};

/** A judge that answers with whatever `answers` returns for the prompt. */
const scriptedJudge = (answers: (prompt: string) => unknown): Judge => ({
  available: () => Promise.resolve(true),
  model: "test-model",
  name: "test-judge",
  run: ({ prompt: text }) =>
    Promise.resolve({ answer: answers(text), costUsd: 0.01, raw: "{}" }),
  version: () => Promise.resolve("1"),
});

const criterionIds = (text: string) =>
  [...text.matchAll(/criterionId: (?<id>\S+)/gu)].map(
    (match) => match.groups?.id ?? ""
  );

const fairJudge = scriptedJudge((text) => ({
  assessability: "ASSESSED",
  criteria: criterionIds(text).map((criterionId) => ({
    criterionId,
    files: ["acme.ts"],
    outcome: "PASS",
    reasoning: `checked ${criterionId}`,
    seqs: [3],
  })),
  limitation: "",
}));

const options = (
  gauge: FakeGauge,
  extra: Partial<EvalRunOptions> = {}
): EvalRunOptions => ({
  gauge: { command: gauge.command, judge: fairJudge },
  root: gauge.root,
  runId: "test",
  ...extra,
});

describe("a local Gauge run", () => {
  let gauge: FakeGauge;
  let report: Awaited<ReturnType<typeof runEvals>>;

  beforeAll(async () => {
    gauge = await fakeGauge();
    report = await runEvals([gaugeTarget()], options(gauge));
  });

  it("maps each Gauge run to a judged trial", () => {
    expect(
      report.results.map((result) => [result.agent, result.status])
    ).toStrictEqual([
      ["gauge:claude-code", "pass"],
      ["gauge:codex", "pass"],
    ]);
    const [claude] = report.results;
    expect(claude).toMatchObject({
      agentVersion: expect.stringMatching(
        /^gauge 0\.35\.0, default model, judged by test-judge, spec [0-9a-f]{8}$/u
      ),
      engine: "gauge",
      passRate: 1,
      threshold: 0.5,
    });
    expect(claude?.trials).toHaveLength(2);
    expect(claude?.trials[0]).toMatchObject({
      assertions: [
        {
          message: "checked cr_1",
          name: "Installs the CLI",
          passed: true,
        },
        { message: "checked cr_2", name: "Deploys", passed: true },
      ],
      costUsd: 0.01,
      durationMs: 4200,
      gaugeRunId: "r_0",
      passed: true,
      turns: 7,
    });
    expect(report.costUsd).toBeCloseTo(0.04);
  });

  it("saves the prompt as a named, tagged Gauge eval set and runs it", async () => {
    const [set] = JSON.parse(
      await readFile(path.join(gauge.state, "evals.json"), "utf-8")
    ) as Record<string, unknown>[];
    expect(set).toMatchObject({
      agents: [
        { agent: "CLAUDE_CODE", models: [] },
        { agent: "CODEX_CLI", models: [] },
      ],
      criteria: [
        { id: "cr_1", name: "Installs the CLI" },
        { id: "cr_2", name: "Deploys" },
      ],
      name: "console.create-project.agent · Set up Acme",
      promptText: "Set up Acme project proj-9, then deploy it.",
      sampleCount: 2,
      tags: ["copybook", "console", "console/create-project/done"],
    });
    const launched = JSON.parse(
      await readFile(path.join(gauge.state, "launch.json"), "utf-8")
    ) as { args: string[] };
    expect(launched.args.slice(0, 3)).toStrictEqual(["run", "--eval", "ev_1"]);
  });

  it("publishes each verdict to Gauge as a schema v1 analysis", async () => {
    const analysis = JSON.parse(
      await readFile(path.join(gauge.state, "analysis-r_0.json"), "utf-8")
    ) as Record<string, unknown>;
    expect(analysis).toMatchObject({
      analyst: { model: "test-model", name: "copybook (test-judge)" },
      attempt: 1,
      criteria: [
        {
          criterionId: "cr_1",
          evidence: [
            { kind: "trace", seq: 3 },
            { kind: "diff", path: "acme.ts" },
          ],
          outcome: "PASS",
        },
        {
          criterionId: "cr_2",
          evidence: [
            { kind: "trace", seq: 3 },
            { kind: "diff", path: "acme.ts" },
          ],
          outcome: "PASS",
        },
      ],
      schemaVersion: 1,
      selection: "NOT_MEASURED",
    });
  });

  it("creates Gauge's workspace and runs everything locally", async () => {
    expect(
      existsSync(path.join(gauge.root, ".gauge", "config.json"))
    ).toBeTruthy();
    const calls = await gauge.calls();
    expect(
      calls
        .filter((call) => call[0] !== "--version")
        .every((call) => call.includes("--local"))
    ).toBeTruthy();
  });

  it("saves a transcript per run", async () => {
    const transcripts = await readdir(
      path.join(gauge.root, ".copybook", "results", "evals", prompt.id)
    );
    expect(transcripts.toSorted()).toStrictEqual([
      "gauge-claude-code-1.log",
      "gauge-claude-code-2.log",
      "gauge-codex-1.log",
      "gauge-codex-2.log",
    ]);
  });
});

describe("Gauge engine", () => {
  it("fails a prompt when the judge fails a criterion too often", async () => {
    const gauge = await fakeGauge();
    const strictJudge = scriptedJudge((text) => ({
      assessability: "ASSESSED",
      criteria: criterionIds(text).map((criterionId) => ({
        criterionId,
        files: [],
        outcome: criterionId === "cr_2" ? "FAIL" : "PASS",
        reasoning: "stopped before acme deploy",
        seqs: [3],
      })),
      limitation: "",
    }));
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], passRate: 1 })],
      options(gauge, { gauge: { command: gauge.command, judge: strictJudge } })
    );
    const [result] = report.results;
    expect(result?.status).toBe("fail");
    expect(result?.trials[0]?.assertions[1]).toStrictEqual({
      message: "stopped before acme deploy",
      name: "Deploys",
      passed: false,
    });
  });

  it("caches unchanged prompts by Gauge version, models, and judge", async () => {
    const gauge = await fakeGauge();
    const historyDir = await mkdtemp(
      path.join(os.tmpdir(), "copybook-gauge-history-")
    );
    const first = await runEvals(
      [gaugeTarget({ agents: ["claude-code"] })],
      options(gauge, { historyDir })
    );
    await Promise.all(
      first.results.map((result) =>
        appendHistory(historyDir, result, { date: "2026-12-03", runId: "a" })
      )
    );
    const second = await runEvals(
      [gaugeTarget({ agents: ["claude-code"] })],
      options(gauge, { historyDir })
    );
    expect(second.results[0]).toMatchObject({
      reason: "unchanged since 2026-12-03",
      status: "cached",
    });
  });

  it("doesn't judge sessions that didn't complete", async () => {
    const gauge = await fakeGauge({ failSessions: true });
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge)
    );
    const [result] = report.results;
    expect(result?.status).toBe("fail");
    expect(result?.trials[0]).toMatchObject({
      error: "Gauge session failed (error): Claude Code needs a login.",
      gaugeRunId: "r_0",
    });
    expect(existsSync(path.join(gauge.state, "analysis-r_0.json"))).toBeFalsy();
  });

  it("judges a session Gauge stopped because the agent asked a question", async () => {
    const gauge = await fakeGauge({ askQuestion: true });
    const prompts: string[] = [];
    const judge = scriptedJudge((text) => {
      prompts.push(text);
      return {
        assessability: "ASSESSED",
        criteria: criterionIds(text).map((criterionId) => ({
          criterionId,
          files: [],
          outcome: "FAIL",
          reasoning: "asked instead of deploying",
          seqs: [3],
        })),
        limitation: "",
      };
    });
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge, { gauge: { command: gauge.command, judge } })
    );
    const [result] = report.results;
    expect(result?.status).toBe("fail");
    expect(result?.trials[0]).toMatchObject({
      assertions: [
        { message: "asked instead of deploying", passed: false },
        { message: "asked instead of deploying", passed: false },
      ],
      gaugeRunId: "r_0",
      passed: false,
    });
    expect(result?.trials[0]?.error).toBeUndefined();
    expect(prompts[0]).toContain(
      "canceled, ended by supervisor_stop (Stopped: the agent asked a question, and local runs have no user to answer it), 7 turns"
    );
    expect(
      existsSync(path.join(gauge.state, "analysis-r_0.json"))
    ).toBeTruthy();
  });

  it("fails the launch with Gauge's message when Gauge prints no batch", async () => {
    const gauge = await fakeGauge({ launchFails: true });
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge)
    );
    const [result] = report.results;
    expect(result?.status).toBe("fail");
    expect(result?.trials[0]?.error).toMatch(
      /^gauge run --eval ev_1 .* exited 2: .*Gauge couldn't start the batch\./su
    );
  });

  it("fails the trial when the judge never answers with valid JSON", async () => {
    const gauge = await fakeGauge();
    const confused = scriptedJudge(() => "not json");
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge, { gauge: { command: gauge.command, judge: confused } })
    );
    expect(report.results[0]?.trials[0]?.error).toMatch(
      /^The judge couldn't grade this run: /u
    );
    expect(report.results[0]?.trials[0]?.costUsd).toBeCloseTo(0.02);
  });

  it("skips with a reason when Gauge isn't installed", async () => {
    const gauge = await fakeGauge();
    const report = await runEvals(
      [gaugeTarget()],
      options(gauge, {
        gauge: { command: path.join(gauge.root, "no-gauge"), judge: fairJudge },
      })
    );
    expect(report.results.map((result) => result.status)).toStrictEqual([
      "skip",
      "skip",
    ]);
    expect(report.results[0]?.reason).toMatch(/npm i -g @withgauge\/cli/u);
  });

  it("skips with Gauge's hint when Docker isn't running", async () => {
    const gauge = await fakeGauge({
      runtime: "runtime-docker-unavailable.json",
    });
    const report = await runEvals([gaugeTarget()], options(gauge));
    expect(report.results[0]).toMatchObject({ status: "skip" });
    expect(report.results[0]?.reason).toMatch(
      /^Docker isn't running\. Start Docker/u
    );
    const calls = await gauge.calls();
    expect(calls.some((call) => call[0] === "run")).toBeFalsy();
  });

  it("skips an agent with no login on this machine, and runs the rest", async () => {
    const gauge = await fakeGauge({ missingLogins: ["CLAUDE_CODE"] });
    const report = await runEvals([gaugeTarget({ trials: 1 })], options(gauge));
    expect(
      report.results.map((result) => [result.agent, result.status])
    ).toStrictEqual([
      ["gauge:claude-code", "skip"],
      ["gauge:codex", "pass"],
    ]);
    expect(report.results[0]).toMatchObject({
      reason:
        "No CLAUDE_CODE login found on this machine. Fix: log in, or set its API key.",
      trials: [],
    });
    const launched = JSON.parse(
      await readFile(path.join(gauge.state, "launch.json"), "utf-8")
    ) as { args: string[] };
    expect(launched.args).not.toContain("claude-code");
  });

  it("launches nothing when no agent has a login", async () => {
    const gauge = await fakeGauge({
      missingLogins: ["CLAUDE_CODE", "CODEX_CLI"],
    });
    const report = await runEvals([gaugeTarget()], options(gauge));
    expect(report.results.map((result) => result.status)).toStrictEqual([
      "skip",
      "skip",
    ]);
    expect(existsSync(path.join(gauge.state, "launch.json"))).toBeFalsy();
  });

  it("treats a verdict that cites nothing the run recorded as unassessable", async () => {
    const gauge = await fakeGauge();
    const vague = scriptedJudge((text) => ({
      assessability: "ASSESSED",
      criteria: criterionIds(text).map((criterionId) => ({
        criterionId,
        files: ["made-up.ts"],
        outcome: "PASS",
        reasoning: "looked fine",
        seqs: criterionId === "cr_1" ? [3, 99] : [99],
      })),
      limitation: "",
    }));
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge, { gauge: { command: gauge.command, judge: vague } })
    );
    const [result] = report.results;
    expect(result?.status).toBe("fail");
    expect(result?.trials[0]?.error).toBeUndefined();
    expect(result?.trials[0]?.assertions).toStrictEqual([
      { message: "looked fine", name: "Installs the CLI", passed: true },
      {
        message:
          "unassessable: looked fine (Unassessable: the judge cited no event or changed file from this run.)",
        name: "Deploys",
        passed: false,
      },
    ]);
    const analysis = JSON.parse(
      await readFile(path.join(gauge.state, "analysis-r_0.json"), "utf-8")
    ) as Record<string, unknown>;
    expect(analysis).toMatchObject({
      assessability: "PARTIAL",
      criteria: [
        { evidence: [{ kind: "trace", seq: 3 }], outcome: "PASS" },
        { evidence: [], outcome: "UNASSESSABLE" },
      ],
      limitation: "The recorded evidence didn't settle every criterion.",
    });
  });

  it("fails a passing run whose verdict Gauge rejects, and says why", async () => {
    const gauge = await fakeGauge({ rejectAnalysis: true });
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge)
    );
    const [result] = report.results;
    expect(result).toMatchObject({ passRate: 1, status: "fail" });
    expect(result?.trials[0]?.error).toMatch(
      /^Gauge didn't accept the verdict, so Gauge's own views won't show it: error: Invalid analysis: Gauge rejects every analysis today/u
    );
    expect(result && formatEvalResult(result)).toContain(
      "Gauge didn't accept the verdict"
    );
    const transcript = await readFile(
      path.join(
        gauge.root,
        ".copybook",
        "results",
        "evals",
        prompt.id,
        "gauge-claude-code-1.log"
      ),
      "utf-8"
    );
    expect(transcript).toContain("Gauge didn't accept the verdict");
  });

  it("skips Gauge jobs once the budget is spent", async () => {
    const gauge = await fakeGauge();
    const report = await runEvals(
      [gaugeTarget()],
      options(gauge, { budgetUsd: 0 })
    );
    expect(report.results.map((result) => result.reason)).toStrictEqual([
      "budget exhausted",
      "budget exhausted",
    ]);
  });

  it("filters agents by name, with or without the gauge: prefix", async () => {
    const gauge = await fakeGauge();
    const report = await runEvals(
      [gaugeTarget({ trials: 1 })],
      options(gauge, { agents: ["gauge:codex"] })
    );
    expect(report.results.map((result) => result.agent)).toStrictEqual([
      "gauge:codex",
    ]);
  });

  it("uses hosted Gauge's own judgments with --hosted", async () => {
    const gauge = await fakeGauge();
    const report = await runEvals(
      [gaugeTarget({ trials: 1 })],
      options(gauge, { gauge: { command: gauge.command, hosted: true } })
    );
    expect(
      report.results.map((result) => [result.agent, result.status])
    ).toStrictEqual([
      ["gauge:claude-code", "pass"],
      ["gauge:codex", "fail"],
    ]);
    expect(report.results[0]?.trials[0]).toMatchObject({
      assertions: [
        { message: "hosted judge", name: "Installs the CLI", passed: true },
        { message: "hosted judge", name: "Deploys", passed: true },
      ],
      gaugeRunId: "hr_0",
    });
    expect(report.results[0]?.agentVersion).toMatch(
      /^gauge 0\.35\.0, default model, hosted, spec [0-9a-f]{8}$/u
    );
    const calls = await gauge.calls();
    expect(calls.some((call) => call.includes("inspect"))).toBeFalsy();
  });

  it("skips hosted runs with Gauge's fix when you're not signed in to Gauge", async () => {
    const gauge = await fakeGauge({ hostedLogin: false });
    const report = await runEvals(
      [gaugeTarget({ trials: 1 })],
      options(gauge, { gauge: { command: gauge.command, hosted: true } })
    );
    expect(report.results.map((result) => result.status)).toStrictEqual([
      "skip",
      "skip",
    ]);
    expect(report.results[0]?.reason).toBe(
      "Hosted Gauge needs a Gauge account. Not logged in. Run `gauge auth login` or set GAUGE_API_TOKEN."
    );
    const calls = await gauge.calls();
    expect(
      calls.some((call) => call[0] === "eval" || call[0] === "run")
    ).toBeFalsy();
  });
});

const setSpec = (
  overrides: Partial<Parameters<typeof evalSetSpec>[0]["options"]> = {}
) =>
  evalSetSpec({
    id: "site.home.setup-agent",
    options: {
      agents: ["claude-code"],
      criteria,
      engine: "gauge",
      journey: "onboarding",
      repo: { ref: "main", url: "https://github.com/acme/starter" },
      tags: ["launch", "site"],
      trials: 99,
      ...overrides,
    },
    placements: ["site/home", "site/docs/components"],
    prompt: "Set up Copybook.",
    title: "Set up Copybook with your agent",
  });

describe(evalSetSpec, () => {
  it("names and tags the eval set so Gauge groups prompts by area and placement", () => {
    expect(setSpec()).toMatchObject({
      journey: "onboarding",
      name: "site.home.setup-agent · Set up Copybook with your agent",
      repoRef: "main",
      repoUrl: "https://github.com/acme/starter",
      sampleCount: 50,
      tags: ["copybook", "site", "site/home", "site/docs/components", "launch"],
    });
    expect(evalSetTags("plain", [])).toStrictEqual(["copybook", "plain"]);
  });

  it("finds its own eval set by the id at the start of the name", () => {
    const name = evalSetName("site.home.setup-agent", "Set up");
    expect(ownsEvalSet(name, "site.home.setup-agent")).toBeTruthy();
    expect(ownsEvalSet(name, "site.home")).toBeFalsy();
    expect(ownsEvalSet("site.home", "site.home")).toBeTruthy();
  });
});

describe(editFlags, () => {
  const files = { criteria: "c.json", prompt: "p.md" };
  const spec = setSpec({ trials: 1 });
  const saved = {
    agents: [{ agent: "CLAUDE_CODE", models: [] }],
    criteria: spec.criteria.map((criterion, index) => ({
      ...criterion,
      id: `cr_${index + 1}`,
    })),
    id: "ev_1",
    journey: null,
    name: spec.name,
    promptText: "Set up Copybook.\n",
    repoRef: "main",
    repoUrl: "https://github.com/acme/starter",
    sampleCount: 1,
    tags: [...spec.tags].toReversed(),
  };

  it("changes nothing when Gauge already matches, except a hosted journey", () => {
    expect(editFlags(spec, saved, files, false)).toStrictEqual([]);
    expect(editFlags(spec, saved, files, true)).toStrictEqual([
      "--journey",
      "onboarding",
    ]);
  });

  it("matches a hosted journey by the display name or id Gauge returns", () => {
    const journey = (value: SavedEvalSet["journey"]) =>
      editFlags(spec, { ...saved, journey: value }, files, true);
    expect(journey({ id: "j_1", name: "Onboarding" })).toStrictEqual([]);
    expect(journey("Onboarding")).toStrictEqual([]);
    expect(
      journey({ id: "onboarding", name: "Getting started" })
    ).toStrictEqual([]);
    expect(
      editFlags(
        setSpec({ journey: "activation-cross-sell", trials: 1 }),
        { ...saved, journey: { id: "j_2", name: "Activation / Cross-sell" } },
        files,
        true
      )
    ).toStrictEqual([]);
    expect(journey({ id: "j_3", name: "Maintenance" })).toStrictEqual([
      "--journey",
      "onboarding",
    ]);
  });

  it("never matches two journeys whose names have no letters or digits to compare", () => {
    expect(
      editFlags(
        setSpec({ journey: "導入", trials: 1 }),
        { ...saved, journey: { id: "j_4", name: "オンボーディング" } },
        files,
        true
      )
    ).toStrictEqual(["--journey", "導入"]);
  });

  it("sends only what changed", () => {
    const changed = setSpec({
      criteria: [{ name: "Deploys", rubric: "Runs acme deploy." }],
      repo: undefined,
      tags: [],
      trials: 3,
    });
    expect(
      editFlags(changed, { ...saved, promptText: "Old prompt" }, files, false)
    ).toStrictEqual([
      "--file",
      "p.md",
      "--criteria-file",
      "c.json",
      "--samples",
      "3",
      "--tag",
      "copybook",
      "--tag",
      "site",
      "--tag",
      "site/home",
      "--tag",
      "site/docs/components",
      "--clear-repo",
    ]);
  });
});

describe("review fixes", () => {
  it("reruns a prompt whose criteria changed, even when its text didn't", async () => {
    const gauge = await fakeGauge();
    const historyDir = await mkdtemp(
      path.join(os.tmpdir(), "copybook-gauge-history-")
    );
    const first = await runEvals(
      [gaugeTarget({ agents: ["claude-code"] })],
      options(gauge, { historyDir })
    );
    await Promise.all(
      first.results.map((result) =>
        appendHistory(historyDir, result, { date: "2026-12-03", runId: "a" })
      )
    );
    const second = await runEvals(
      [
        gaugeTarget({
          agents: ["claude-code"],
          criteria: [{ name: "Deploys", rubric: "Reports the deploy URL." }],
        }),
      ],
      options(gauge, { historyDir })
    );
    expect(second.results[0]?.status).toBe("pass");
  });

  it("fails a prompt when Gauge reports an error, even if its runs passed", async () => {
    const gauge = await fakeGauge({ hostedError: "Gauge lost a session." });
    const report = await runEvals(
      [gaugeTarget({ agents: ["claude-code"], trials: 1 })],
      options(gauge, { gauge: { command: gauge.command, hosted: true } })
    );
    expect(report.results[0]).toMatchObject({
      passRate: 1,
      reason: "Gauge lost a session.",
      status: "fail",
    });
  });

  it("skips progress lines that look like JSON before Gauge's output", () => {
    expect(
      parseJsonOutput('Pulling image...\n[warn] slow network\n{"ready":true}')
    ).toStrictEqual({ ready: true });
  });

  it("rejects an unknown engine instead of running it as Copybook's", () => {
    expect(() =>
      defineEval(prompt, {
        agents: ["claude-code"],
        criteria,
        engine: "gaguge",
      } as unknown as Parameters<typeof defineEval>[1])
    ).toThrow('engine "gaguge". Use "copybook" or "gauge".');
  });

  it("runs nothing, rather than refusing, when no evals are selected locally", () => {
    expect(selectSpecs([], "gauge", false)).toStrictEqual({
      engineWarnings: [],
      specs: [],
    });
  });
});

describe("organizing prompts in Gauge", () => {
  it("updates the same eval set when the prompt changes, instead of adding another", async () => {
    const gauge = await fakeGauge();
    await runEvals([gaugeTarget({ trials: 1 })], options(gauge));
    const changed: EvalTarget = {
      ...gaugeTarget({ params: () => ({ projectId: "proj-10" }), trials: 1 }),
      contentHash: "hash-2",
    };
    await runEvals([changed], options(gauge));
    const evals = JSON.parse(
      await readFile(path.join(gauge.state, "evals.json"), "utf-8")
    ) as { promptText: string; revision: number }[];
    expect(evals).toHaveLength(1);
    expect(evals[0]).toMatchObject({
      promptText: "Set up Acme project proj-10, then deploy it.",
      revision: 2,
    });
  });

  it("files the eval under its journey on hosted Gauge, and tags it locally", async () => {
    const gauge = await fakeGauge();
    const hosted = () =>
      runEvals(
        [gaugeTarget({ journey: "onboarding", tags: ["launch"], trials: 1 })],
        options(gauge, { gauge: { command: gauge.command, hosted: true } })
      );
    await hosted();
    await hosted();
    const [set] = JSON.parse(
      await readFile(path.join(gauge.state, "evals.json"), "utf-8")
    ) as { journey: unknown; revision: number; tags: string[] }[];
    expect(set?.journey).toStrictEqual({
      id: "j_onboarding",
      name: "Onboarding",
    });
    expect(set?.tags).toContain("launch");
    expect(set?.revision).toBe(1);

    const local = await fakeGauge();
    const report = await runEvals(
      [gaugeTarget({ journey: "onboarding", trials: 1 })],
      options(local)
    );
    expect(report.results.map((result) => result.status)).toStrictEqual([
      "pass",
      "pass",
    ]);
  });
});

describe(toVerdict, () => {
  const frozen = [
    { id: "criterion-1", name: "A", rubric: "a" },
    { id: "criterion-2", name: "B", rubric: "b" },
  ];

  it("marks criteria the judge skipped as unassessable, not passed", () => {
    expect(
      toVerdict(
        {
          assessability: "ASSESSED",
          criteria: [
            {
              criterionId: "criterion-1",
              files: [],
              outcome: "PASS",
              reasoning: "ok",
              seqs: [4],
            },
          ],
          limitation: "",
        },
        frozen
      )
    ).toStrictEqual({
      assessability: "PARTIAL",
      criteria: [
        {
          criterionId: "criterion-1",
          evidence: [{ kind: "trace", seq: 4 }],
          outcome: "PASS",
          reasoning: "ok",
        },
        {
          criterionId: "criterion-2",
          evidence: [],
          outcome: "UNASSESSABLE",
          reasoning: "The judge didn't assess this criterion.",
        },
      ],
      limitation: "The recorded evidence didn't settle every criterion.",
    });
  });

  it("keeps only evidence the run recorded", () => {
    const refs = evidenceRefs(
      '{"seq":0,"turn":1}\n{"seq":7,"turn":2}\nnot json\n',
      "diff --git a/src/db.ts b/src/db.ts\n+x\ndiff --git a/old.ts b/new.ts\n"
    );
    expect(refs).toStrictEqual({
      files: new Set(["src/db.ts", "old.ts", "new.ts"]),
      seqs: new Set([0, 7]),
    });
    const verdict = toVerdict(
      {
        assessability: "ASSESSED",
        criteria: [
          {
            criterionId: "criterion-1",
            files: ["src/db.ts", "src/other.ts"],
            outcome: "FAIL",
            reasoning: "wrong driver",
            seqs: [7, 7, 8, -1, 1.5],
          },
          {
            criterionId: "criterion-2",
            files: ["x.ts"],
            outcome: "UNASSESSABLE",
            reasoning: "no output",
            seqs: [0],
          },
        ],
        limitation: "",
      },
      frozen,
      refs
    );
    expect(verdict.criteria.map((item) => item.evidence)).toStrictEqual([
      [
        { kind: "trace", seq: 7 },
        { kind: "diff", path: "src/db.ts" },
      ],
      [],
    ]);
  });

  it("rejects answers without criteria", () => {
    expect(() => toVerdict({ assessability: "ASSESSED" }, frozen)).toThrow(
      "the judge's answer has no criteria list"
    );
  });
});

/** A Gauge CLI whose every command returns `result`. */
const stubCli = (result: {
  code: number | null;
  stderr?: string;
  stdout?: string;
  timedOut?: boolean;
}): GaugeCli => ({
  json: () => Promise.reject(new Error("not used")),
  run: () =>
    Promise.resolve({
      durationMs: 0,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      stderr: result.stderr ?? "",
      stdout: result.stdout ?? "",
      timedOut: false,
      ...result,
    }),
});

describe(hostedProblem, () => {
  it("is fine when Gauge says you're signed in", async () => {
    await expect(hostedProblem(stubCli({ code: 0 }))).resolves.toBeUndefined();
  });

  it("doesn't call a timed-out check a missing account", async () => {
    await expect(
      hostedProblem(stubCli({ code: null, timedOut: true }))
    ).resolves.toBe(
      "Couldn't check your Gauge login: `gauge auth status` timed out. Check your connection, then retry."
    );
  });
});

describe(codexFailure, () => {
  it("shows Codex's last error, not its banner, with a login hint", () => {
    const output = [
      "WARNING: This thread is configured to ask a human for approval.",
      "OpenAI Codex v0.174.0",
      "--------",
      "user",
      "You are grading a coding agent's recorded session.",
      "ERROR: Reconnecting... 5/5",
      "ERROR: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header",
    ].join("\n");
    expect(codexFailure({ code: 1, output, timedOut: false })).toBe(
      "the judge exited 1: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header Check the Codex judge's login: run `codex login`, or set CODEX_HOME to a Codex home that has one, or set OPENAI_API_KEY."
    );
  });

  it("falls back to the end of what Codex printed", () => {
    const output = `${"banner ".repeat(200)}\nthe model refused`;
    expect(codexFailure({ code: 2, output, timedOut: false })).toMatch(
      /^the judge exited 2: .*the model refused$/su
    );
  });
});

describe(claudeFailure, () => {
  it("shows Claude's own error, with a login hint when the API refused it", () => {
    const stdout = JSON.stringify({
      api_error_status: 401,
      is_error: true,
      result:
        'Failed to authenticate. API Error: 401 {"error":"Invalid API key"}',
      usage: { input_tokens: 0, server_tool_use: { web_search_requests: 0 } },
    });
    expect(
      claudeFailure({ code: 1, output: stdout, stdout, timedOut: false })
    ).toBe(
      'the judge exited 1: Failed to authenticate. API Error: 401 {"error":"Invalid API key"} Check the judge\'s login: it uses your Claude Code login or ANTHROPIC_API_KEY, and inherits ANTHROPIC_BASE_URL and CLAUDE_CONFIG_DIR from your shell.'
    );
  });

  it("falls back to what the judge printed", () => {
    expect(
      claudeFailure({
        code: 127,
        output: "claude: command not found\n",
        stdout: "",
        timedOut: false,
      })
    ).toBe("the judge exited 127: claude: command not found");
    expect(
      claudeFailure({ code: null, output: "", stdout: "", timedOut: true })
    ).toBe("the judge timed out");
  });
});

describe(selectSpecs, () => {
  const copybookSpec = defineEval(prompt, { agents: ["literal"], assert: [] });
  const gaugeSpec = gaugeTarget().spec;
  const specs: EvalSpec[] = [copybookSpec, gaugeSpec];

  it("runs every engine in CI", () => {
    expect(selectSpecs(specs, undefined, true).specs).toHaveLength(2);
    expect(selectSpecs(specs, "gauge", true).specs).toStrictEqual([gaugeSpec]);
  });

  it("runs only Gauge specs locally, and warns about the rest", () => {
    expect(selectSpecs(specs, undefined, false)).toStrictEqual({
      engineWarnings: [
        "Skipped 1 Copybook-engine eval: they run only in CI or with --unsafe-local. Gauge evals ran.",
      ],
      specs: [gaugeSpec],
    });
  });

  it("refuses to run Copybook-engine specs locally", () => {
    expect(() => selectSpecs([copybookSpec], undefined, false)).toThrow(
      /run them in CI/iu
    );
  });
});
