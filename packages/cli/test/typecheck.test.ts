import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { defineSnippet } from "@copybook/core";
import { describe, expect, it } from "vitest";

import { runTests } from "../src/test/runner";
import { diagnosticsByFile, TYPECHECK_PACKAGES } from "../src/test/typecheck";
import type { TestCase } from "../src/test/types";

describe(diagnosticsByFile, () => {
  it("splits tsc output by file, with continuation lines", () => {
    const cwd = "/sandbox";
    const files = [
      "/sandbox/cases/a/snippet.ts",
      "/sandbox/cases/b/snippet.ts",
    ];
    const output = [
      "cases/b/snippet.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  The expected type comes from here.",
      "cases/a/snippet.ts(1,1): error TS2304: Cannot find name 'nope'.",
      "error TS5023: Unknown compiler option '--bad'.",
    ].join("\n");

    const { byFile, global } = diagnosticsByFile(output, files, cwd);

    expect(byFile.get(files[1] as string)).toStrictEqual([
      "cases/b/snippet.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  The expected type comes from here.",
    ]);
    expect(byFile.get(files[0] as string)).toHaveLength(1);
    expect(global).toStrictEqual([
      "error TS5023: Unknown compiler option '--bad'.",
    ]);
  });
});

/**
 * A sandbox that looks installed, with a fake `tsc` that fails any file
 * containing BAD and logs each invocation.
 */
const fakeSandbox = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "copybook-typecheck-"));
  const hash = createHash("sha256")
    .update([...new Set(TYPECHECK_PACKAGES)].toSorted().join("\n"))
    .digest("hex")
    .slice(0, 16);
  const sandbox = path.join(
    root,
    "node_modules",
    ".cache",
    "copybook",
    "sandboxes",
    hash
  );
  const bin = path.join(sandbox, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(sandbox, ".installed"), "");
  const log = path.join(root, "tsc.log");
  await writeFile(
    path.join(bin, "tsc"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const files = process.argv.slice(2).filter((arg) => arg.endsWith(".ts"));
fs.appendFileSync(${JSON.stringify(log)}, files.length + "\\n");
let failed = false;
for (const file of files) {
  if (fs.readFileSync(file, "utf-8").includes("BAD")) {
    failed = true;
    console.log(path.relative(process.cwd(), file) + "(1,1): error TS2304: Cannot find name 'BAD'.");
  }
}
process.exit(failed ? 2 : 0);
`
  );
  await chmod(path.join(bin, "tsc"), 0o755);
  return { log, root };
};

const snippetCase = (id: string, code: string): TestCase => ({
  definition: defineSnippet({ code, id, lang: "ts", verify: "typecheck" }),
  id,
  lang: "ts",
  tier: "typecheck",
});

describe("typecheck tier", () => {
  it("runs one tsc for every snippet in a sandbox, and fails only the bad one", async () => {
    const { log, root } = await fakeSandbox();
    const cases = [
      snippetCase("tc.good-1", "const a = 1;"),
      snippetCase("tc.bad", "BAD;"),
      snippetCase("tc.good-2", "const b = 2;"),
    ];

    const report = await runTests(cases, { concurrency: 2, root, runId: "t" });

    expect(
      report.results.map((result) => [result.id, result.status])
    ).toStrictEqual([
      ["tc.good-1", "pass"],
      ["tc.bad", "fail"],
      ["tc.good-2", "pass"],
    ]);
    expect(report.results[1]?.message).toMatch(
      /^tsc exited with 2\ncases\/tc\.bad-\/snippet\.ts\(1,1\): error TS2304/u
    );
    // One tsc run for all three snippets.
    const runs = await readFile(log, "utf-8");
    expect(runs.trim()).toBe("3");
  });
});
