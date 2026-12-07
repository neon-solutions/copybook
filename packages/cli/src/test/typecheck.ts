import { writeFile } from "node:fs/promises";
import path from "node:path";

import { exec } from "./exec";
import { caseDir, npmSandbox } from "./sandbox";
import type { Check } from "./syntax";
import type { TestCase } from "./types";

export const TYPECHECK_PACKAGES = ["typescript@^7", "@types/node@^24"];
const OUTPUT_TAIL_LINES = 30;
const BASE_TIMEOUT_MS = 60_000;
const TIMEOUT_PER_FILE_MS = 2000;

/** Flags shared by every typecheck. Sandboxes can sit below a project's tsconfig.json; these decide. */
const TSC_FLAGS = [
  "--ignoreConfig",
  "--noEmit",
  "--strict",
  "--target",
  "es2022",
  "--module",
  "esnext",
  "--moduleResolution",
  "bundler",
  "--skipLibCheck",
  "--types",
  "node",
  "--lib",
  "es2022,dom",
];

/** One snippet to typecheck, already rendered. */
export interface TypecheckJob {
  code: string;
  testCase: TestCase;
}

const tail = (text: string) =>
  text.trim().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");

/** Snippets that need the same npm packages share a sandbox, and one `tsc` run. */
const sandboxKey = (testCase: TestCase) =>
  [...new Set(testCase.deps?.npm)].toSorted().join("\n");

const DIAGNOSTIC = /^(?<file>.+?)\(\d+,\d+\): /u;

/**
 * Splits `tsc` output by file. A line that names a file starts that file's
 * diagnostics, and indented lines after it continue them. Lines that name
 * no file, such as a bad flag, are returned under `global`.
 */
export const diagnosticsByFile = (
  output: string,
  files: readonly string[],
  cwd: string
) => {
  const known = new Map<string, string>();
  for (const file of files) {
    known.set(path.resolve(file), file);
  }
  const byFile = new Map<string, string[]>();
  const global: string[] = [];
  let current: string[] | undefined;
  for (const line of output.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const named = DIAGNOSTIC.exec(line)?.groups?.file;
    const file = named ? known.get(path.resolve(cwd, named)) : undefined;
    if (file) {
      current = byFile.get(file) ?? [];
      byFile.set(file, current);
      current.push(line);
    } else if (/^\s/u.test(line) && current) {
      current.push(line);
    } else {
      current = undefined;
      global.push(line);
    }
  }
  return { byFile, global };
};

const typecheckGroup = async (
  jobs: readonly TypecheckJob[],
  root: string
): Promise<Check[]> => {
  const npm = jobs[0]?.testCase.deps?.npm ?? [];
  const sandbox = await npmSandbox(root, [...npm, ...TYPECHECK_PACKAGES]);
  const files = await Promise.all(
    jobs.map(async ({ code, testCase }) => {
      const dir = await caseDir(
        sandbox,
        `${testCase.id}-${testCase.variant ?? ""}`
      );
      const file = path.join(dir, "snippet.ts");
      // `export {}` makes the file a module, so top-level await is allowed
      // and snippets in the same run can't see each other's declarations.
      await writeFile(file, `${code}\nexport {};\n`);
      return file;
    })
  );
  const result = await exec(
    path.join(sandbox, "node_modules", ".bin", "tsc"),
    // Relative paths come back in diagnostics exactly as given, even when
    // the sandbox path goes through a symlink such as macOS's /var.
    [...TSC_FLAGS, ...files.map((file) => path.relative(sandbox, file))],
    {
      cwd: sandbox,
      maxOutput: 4 * 1024 * 1024,
      timeoutMs: BASE_TIMEOUT_MS + TIMEOUT_PER_FILE_MS * files.length,
    }
  );
  if (result.timedOut) {
    return jobs.map(() => ({ message: "tsc timed out", status: "fail" }));
  }
  if (result.code === 0) {
    return jobs.map(() => ({ status: "pass" }));
  }
  const { byFile, global } = diagnosticsByFile(result.output, files, sandbox);
  return files.map((file): Check => {
    const lines = byFile.get(file);
    if (lines) {
      return {
        message: `tsc exited with ${result.code}\n${tail(lines.join("\n"))}`,
        status: "fail",
      };
    }
    // An error tsc couldn't pin on any file fails every snippet in the run.
    return global.length > 0 && byFile.size === 0
      ? {
          message: `tsc exited with ${result.code}\n${tail(global.join("\n"))}`,
          status: "fail",
        }
      : { status: "pass" };
  });
};

/**
 * Typechecks every snippet with one `tsc` process per sandbox, instead of
 * one per snippet: TypeScript starts and loads `@types/node` once.
 * Results come back in the order of `jobs`.
 */
export const typecheckAll = async (
  jobs: readonly TypecheckJob[],
  root: string,
  onGroup?: (indexes: readonly number[], checks: readonly Check[]) => void
): Promise<Check[]> => {
  const groups = new Map<string, number[]>();
  for (const [index, job] of jobs.entries()) {
    const key = sandboxKey(job.testCase);
    groups.set(key, [...(groups.get(key) ?? []), index]);
  }
  const checks: Check[] = Array.from({ length: jobs.length });
  await Promise.all(
    [...groups.values()].map(async (indexes) => {
      const group = indexes.map((index) => jobs[index] as TypecheckJob);
      const results = await typecheckGroup(group, root).catch(
        (error: unknown): Check[] =>
          group.map(() => ({
            message: error instanceof Error ? error.message : String(error),
            status: "fail",
          }))
      );
      for (const [position, index] of indexes.entries()) {
        checks[index] = results[position] as Check;
      }
      onGroup?.(indexes, results);
    })
  );
  return checks;
};
