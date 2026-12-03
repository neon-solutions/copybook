import { describe, expect, it } from "vitest";

import type { ManifestEntry } from "../src/manifest";
import { buildReport, REPORT_MARKER } from "../src/report";

const entry: ManifestEntry = {
  aliases: [],
  embeds: [],
  hash: "abc",
  id: "console.create-project.agent",
  kind: "prompt",
  owners: [],
  params: {},
  placements: ["console/create-project"],
  source: { export: "setUp", file: "src/create-project.ts" },
  tags: [],
};

const evalResult = (contentHash: string, status: "fail" | "pass") => ({
  agent: "gauge:codex",
  agentVersion: "gauge 0.35.0",
  contentHash,
  costUsd: 0,
  engine: "gauge" as const,
  id: entry.id,
  passRate: status === "pass" ? 1 : 0,
  status,
  threshold: 1,
  trials: [
    {
      agentExitCode: null,
      assertions: [
        {
          message: "stopped before acme deploy",
          name: "Deploys",
          passed: status === "pass",
        },
      ],
      calls: [],
      durationMs: 1,
      passed: status === "pass",
      timedOut: false,
      trial: 1,
    },
  ],
});

describe("agent evals in the report", () => {
  it("lists eval results for changed prompts, with what failed", () => {
    const report = buildReport({
      base: "origin/main",
      diffs: {},
      entries: [entry],
      evals: [evalResult("abc", "fail")],
    });
    expect(report).toContain(
      "| `console.create-project.agent` | codex | Gauge | 0% of 1, needs 100% | ❌ failed |"
    );
    expect(report).toContain(
      "- `console.create-project.agent` · codex · trial 1: **Deploys** stopped before acme deploy"
    );
  });

  it("labels results from an earlier version of the prompt", () => {
    const report = buildReport({
      base: "origin/main",
      diffs: {},
      entries: [entry],
      evals: [evalResult("old-hash", "fail")],
    });
    expect(report).toContain(
      "❌ failed · from an earlier version of this prompt |"
    );
    expect(report).not.toContain("What failed");
  });
});

describe(buildReport, () => {
  it("summarizes changed definitions with tests and diffs", () => {
    const report = buildReport({
      base: "origin/main",
      diffs: { [entry.id]: "-acme deploy\n+acme deploy --yes" },
      entries: [entry],
      renderedIn: { [entry.id]: ["app/new/page.tsx"] },
      tests: [
        {
          durationMs: 1,
          id: entry.id,
          label: "cmd 1",
          status: "pass",
          tier: "syntax",
        },
      ],
    });

    expect(report.startsWith(REPORT_MARKER)).toBeTruthy();
    expect(report).toContain(
      "| `console.create-project.agent` | prompt | console/create-project | app/new/page.tsx | ✅ 1 passed |"
    );
    expect(report).toContain("```diff\n-acme deploy\n+acme deploy --yes\n```");
  });

  it("says when nothing changed", () => {
    expect(
      buildReport({ base: "origin/main", diffs: {}, entries: [] })
    ).toContain("No rendered snippets or prompts changed since `origin/main`.");
  });

  it("lists removed definitions with their file and URL", () => {
    const report = buildReport({
      base: "origin/main",
      diffs: {},
      entries: [],
      removed: [
        { id: "acme.cli.old" },
        {
          file: "public/prompts/setup.md",
          id: "site.prompts.setup",
          url: "/prompts/setup.md",
        },
      ],
    });

    expect(report).toContain("but some were removed.");
    expect(report).toContain(
      "### Removed since `origin/main`\n\n- `acme.cli.old`\n- `site.prompts.setup`: `public/prompts/setup.md`, served at `/prompts/setup.md`, which no longer works"
    );
  });
});
