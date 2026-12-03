import { describe, expect, it } from "vitest";

import type { EvalReport } from "../src/eval/types";
import { nextActions } from "../src/next-actions";
import type { TestReport } from "../src/test/types";
import type { Issue } from "../src/validate";

const issue = (code: Issue["code"], id: string): Issue => ({
  code,
  id,
  level: "error",
  message: "",
});

const report = (statuses: TestReport["results"][number]["status"][]) =>
  ({
    finishedAt: "",
    results: statuses.map((status, index) => ({
      durationMs: 0,
      id: `cli.${index}`,
      status,
      tier: "syntax",
    })),
    runId: "test",
    startedAt: "",
    tiers: ["syntax"],
  }) satisfies TestReport;

type EvalResult = EvalReport["results"][number];

const trial = (
  overrides: Partial<EvalResult["trials"][number]>
): EvalResult["trials"][number] => ({
  agentExitCode: null,
  assertions: [],
  calls: [],
  durationMs: 0,
  passed: false,
  timedOut: false,
  trial: 1,
  ...overrides,
});

const failedEval = (id: string, trials: EvalResult["trials"]): EvalResult => ({
  agent: "gauge:claude-code",
  agentVersion: "",
  contentHash: "",
  costUsd: 0,
  id,
  passRate: 0,
  status: "fail",
  threshold: 1,
  trials,
});

describe(nextActions, () => {
  it("orders fixes before snapshots and keeps destructive steps unsafe", () => {
    const actions = nextActions([
      issue("snapshot-orphaned", "old.id"),
      issue("snapshot-changed", "cli.deploy"),
      issue("render-failed", "cli.init"),
    ]);

    expect(actions.map((action) => action.code)).toStrictEqual([
      "fix-definitions",
      "write-snapshots",
      "prune-snapshots",
    ]);
    expect(actions[1]).toMatchObject({
      argv: ["snapshot"],
      ids: ["cli.deploy"],
      safe: true,
    });
    expect(actions[2]?.safe).toBeFalsy();
  });

  it("reruns only the failing tests, or suggests a first run", () => {
    expect(nextActions([], { test: report(["pass", "fail"]) })).toStrictEqual([
      expect.objectContaining({
        argv: ["test", "--only", "cli.1"],
        code: "fix-tests",
      }),
    ]);
    expect(nextActions([], {})[0]?.code).toBe("run-tests");
    expect(nextActions([], { test: report(["pass"]) })).toStrictEqual([]);
  });

  it("sends failed criteria to the prompts, and errors to the setup", () => {
    // A session that didn't finish gets placeholder assertions, not verdicts.
    const unjudged = trial({
      assertions: [
        {
          message: "not judged: the session didn't complete",
          name: "Deploys",
          passed: false,
        },
      ],
      error: "Gauge session failed (error)",
    });
    const evals: EvalReport = {
      costUsd: 0,
      finishedAt: "",
      results: [
        failedEval("prompt.weak", [
          trial({ assertions: [{ name: "Deploys", passed: false }] }),
        ]),
        failedEval("prompt.judge-401", [
          trial({ error: "The judge couldn't grade this run: 401" }),
        ]),
        failedEval("prompt.rejected", [
          trial({
            assertions: [{ name: "Deploys", passed: true }],
            error: "Gauge didn't accept the verdict",
            passed: true,
          }),
        ]),
        failedEval("prompt.unfinished", [unjudged]),
        failedEval("prompt.mixed", [
          unjudged,
          trial({ assertions: [{ name: "Deploys", passed: false }] }),
        ]),
      ],
      runId: "test",
      startedAt: "",
    };
    const actions = nextActions([], { eval: evals, test: report(["pass"]) });
    expect(
      actions.map((action) => [action.code, action.ids, action.safe])
    ).toStrictEqual([
      ["review-evals", ["prompt.weak", "prompt.mixed"], true],
      [
        "fix-eval-errors",
        [
          "prompt.judge-401",
          "prompt.rejected",
          "prompt.unfinished",
          "prompt.mixed",
        ],
        false,
      ],
    ]);
  });
});
