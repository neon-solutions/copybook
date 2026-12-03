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
import { beforeAll, describe, expect, it } from "vitest";

import { selectSpecs } from "../src/commands/eval";
import { defineEval } from "../src/eval/define";
import type { EvalSpec } from "../src/eval/define";
import { buildCaseSpecs, caseKey, MAX_CASES } from "../src/eval/gauge/cases";
import { toVerdict } from "../src/eval/gauge/judge";
import type { Judge } from "../src/eval/gauge/judge";
import { appendHistory } from "../src/eval/history";
import { runEvals } from "../src/eval/runner";
import type { EvalRunOptions, EvalTarget } from "../src/eval/runner";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "gauge");

const prompt = definePrompt({
  id: "console.create-project.agent",
  params: { projectId: p.string().example("proj-1") },
  template: (t, { projectId }) =>
    t`Set up Acme project ${projectId}, then deploy it.`,
});

const criteria = [
  { name: "Installs the CLI", rubric: "Installs acme or uses npx acme." },
  { name: "Deploys", rubric: "Runs acme deploy and reports the URL." },
];

const gaugeTarget = (
  overrides: Partial<Parameters<typeof defineEval>[1]> = {}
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
  failSessions = false,
  runtime = "runtime-ready.json",
}: {
  failSessions?: boolean;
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
const failSessions = ${JSON.stringify(failSessions)};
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
if (has("run", "--apply") && args.includes("--hosted")) {
  const spec = JSON.parse(fs.readFileSync(args[2], "utf-8"));
  fs.writeFileSync(path.join(state, "hosted.json"), JSON.stringify(spec));
  out({ createdRuns: 1, requestedRuns: 1, runIds: [], runRequestId: "req_1" });
  process.exit(0);
}
if (has("run", "wait")) {
  const spec = JSON.parse(fs.readFileSync(path.join(state, "hosted.json"), "utf-8"));
  const item = spec.cases[0];
  const runs = item.config.agents.map((agent, index) => ({
    agent: agent.agent, batchId: "b_1", criterionResults: item.criteria.map((criterion) => ({
      criterionId: null, name: criterion.name, passed: index === 0, reasoning: "hosted judge",
    })),
    id: "hr_" + index, judge: { status: "COMPLETED" }, model: "default",
    result: index === 0 ? "PASSED" : "QUALITY_FAILED", status: "COMPLETED",
  }));
  out({ batches: [{ id: "b_1", runs }], error: null, id: "req_1", result: "QUALITY_FAILED", settled: true, status: "COMPLETED" });
  process.exit(0);
}
if (has("run", "--apply")) {
  const spec = JSON.parse(fs.readFileSync(args[2], "utf-8"));
  const runs = [];
  for (const item of spec.cases) {
    for (const { agent } of item.config.agents) {
      for (let sample = 1; sample <= (item.config.sampleCount ?? 1); sample += 1) {
        const id = "r_" + runs.length;
        const criteria = (item.criteria ?? []).map((criterion, index) => ({ ...criterion, id: "criterion-" + (index + 1) }));
        fs.writeFileSync(path.join(state, id + ".json"), JSON.stringify({ attempt: 1, configuration: { case: { criteria, prompt: item.prompt } }, durationMs: 4200, id }));
        runs.push({ agent, case: item.key, endedBy: failSessions ? "error" : "supervisor_finish", id, model: "default", outcome: failSessions ? "failed" : "completed", sample, turns: 7, ...(failSessions ? { detail: "Claude Code needs a login." } : {}) });
      }
    }
  }
  fs.writeFileSync(path.join(state, "applied.json"), JSON.stringify(spec));
  out({ batchId: "b_local", next: "analyze", runs });
  process.exit(0);
}
if (has("run", "get") && args.includes("--logs")) {
  process.stdout.write(JSON.stringify({ observedAt: "now", payload: { type: "command", text: "acme deploy" }, seq: 3, turn: 2 }) + "\\n");
  process.exit(0);
}
if (has("run", "get")) { process.stdout.write(fs.readFileSync(path.join(state, args[2] + ".json"), "utf-8")); process.exit(0); }
if (has("run", "diff")) { process.stdout.write("diff --git a/acme.ts b/acme.ts\\n"); process.exit(0); }
if (has("run", "analysis", "save")) {
  fs.copyFileSync(args[args.indexOf("--file") + 1], path.join(state, "analysis-" + args[3] + ".json"));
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
    outcome: "PASS",
    reasoning: `checked ${criterionId}`,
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
      agentVersion: "gauge 0.35.0, default model, judged by test-judge",
      engine: "gauge",
      passRate: 1,
      threshold: 0.5,
    });
    expect(claude?.trials).toHaveLength(2);
    expect(claude?.trials[0]).toMatchObject({
      assertions: [
        {
          message: "checked criterion-1",
          name: "Installs the CLI",
          passed: true,
        },
        { message: "checked criterion-2", name: "Deploys", passed: true },
      ],
      costUsd: 0.01,
      durationMs: 4200,
      gaugeRunId: "r_0",
      passed: true,
      turns: 7,
    });
    expect(report.costUsd).toBeCloseTo(0.04);
  });

  it("sends Gauge the rendered prompt, criteria, agents, and samples", async () => {
    const applied = JSON.parse(
      await readFile(path.join(gauge.state, "applied.json"), "utf-8")
    ) as { cases: { config: unknown; key: string; prompt: string }[] };
    expect(applied.cases[0]).toMatchObject({
      config: {
        agents: [
          { agent: "CLAUDE_CODE", models: [] },
          { agent: "CODEX_CLI", models: [] },
        ],
        sampleCount: 2,
      },
      key: "console-create-project-agent",
      prompt: "Set up Acme project proj-9, then deploy it.",
    });
  });

  it("publishes each verdict to Gauge as a schema v1 analysis", async () => {
    const analysis = JSON.parse(
      await readFile(path.join(gauge.state, "analysis-r_0.json"), "utf-8")
    ) as Record<string, unknown>;
    expect(analysis).toMatchObject({
      analyst: { model: "test-model", name: "copybook (test-judge)" },
      attempt: 1,
      criteria: [
        { criterionId: "criterion-1", evidence: [], outcome: "PASS" },
        { criterionId: "criterion-2", evidence: [], outcome: "PASS" },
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
        outcome: criterionId === "criterion-2" ? "FAIL" : "PASS",
        reasoning: "stopped before acme deploy",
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
    expect(result?.trials[0]?.error).toBe(
      "Gauge session failed (error): Claude Code needs a login."
    );
    expect(existsSync(path.join(gauge.state, "analysis-r_0.json"))).toBeFalsy();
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
    expect(report.results[0]?.agentVersion).toBe(
      "gauge 0.35.0, default model, hosted"
    );
    const calls = await gauge.calls();
    expect(calls.some((call) => call.includes("inspect"))).toBeFalsy();
  });
});

const caseInput = (id: string) => ({
  agents: ["claude-code" as const],
  id,
  options: {
    agents: ["claude-code" as const],
    criteria,
    engine: "gauge" as const,
    inputs: ["docs"],
    repo: { ref: "main", url: "https://github.com/acme/starter" },
  },
  prompt: `Do ${id}`,
  trials: 99,
});

describe(buildCaseSpecs, () => {
  it("splits cases into batches Gauge accepts, with unique kebab-case keys", () => {
    const ids = Array.from(
      { length: MAX_CASES + 1 },
      (_, index) => `site.prompt.${index}`
    );
    const { specs } = buildCaseSpecs(ids.map(caseInput));
    expect(specs.map((spec) => spec.cases.length)).toStrictEqual([
      MAX_CASES,
      1,
    ]);
    expect(specs[0]?.cases[0]).toMatchObject({
      config: {
        inputs: ["docs"],
        repoRef: "main",
        repoUrl: "https://github.com/acme/starter",
        sampleCount: 50,
      },
      key: "site-prompt-0",
    });
  });

  it("keeps keys unique when ids differ only in punctuation", () => {
    const { ids } = buildCaseSpecs([caseInput("a.b"), caseInput("a_b")]);
    expect([...ids.entries()]).toStrictEqual([
      ["a-b", "a.b"],
      ["a-b-2", "a_b"],
    ]);
    expect(caseKey("..", new Set())).toBe("prompt");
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
            { criterionId: "criterion-1", outcome: "PASS", reasoning: "ok" },
          ],
          limitation: "",
        },
        frozen
      ).criteria
    ).toStrictEqual([
      { criterionId: "criterion-1", outcome: "PASS", reasoning: "ok" },
      {
        criterionId: "criterion-2",
        outcome: "UNASSESSABLE",
        reasoning: "The judge didn't assess this criterion.",
      },
    ]);
  });

  it("rejects answers without criteria", () => {
    expect(() => toVerdict({ assessability: "ASSESSED" }, frozen)).toThrow(
      "the judge's answer has no criteria list"
    );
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
