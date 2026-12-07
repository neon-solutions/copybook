import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import type { Command } from "commander";

import { changedIds, removedSince } from "../changes";
import { loadProject } from "../load";
import { buildManifest } from "../manifest";
import { cwd, write } from "../output";
import { buildReport } from "../report";
import { readResults } from "../results";
import { snapshotFile } from "../snapshot";
import { findUsages } from "../usages";
import { buildSnapshots } from "../validate";

interface ReportOptions {
  base: string;
  config?: string;
}

const run = promisify(execFile);

const FILE_HEADER = /^diff --git a\/(?<file>.+?) b\//mu;

/**
 * Each file's diff against `base`, from one `git diff` for all of them.
 * Paths are relative to `root`.
 */
const snapshotDiffs = async (
  root: string,
  base: string,
  files: readonly string[]
) => {
  const diffs = new Map<string, string>();
  if (files.length === 0) {
    return diffs;
  }
  const result = await run(
    "git",
    [
      "diff",
      "--no-color",
      "--no-ext-diff",
      // FILE_HEADER splits on a/ and b/, whatever diff.mnemonicPrefix,
      // diff.noprefix, or diff.srcPrefix say in the user's git config.
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--relative",
      base,
      "--",
      ...files,
    ],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 }
  ).catch(() => null);
  const output = result?.stdout ?? "";
  for (const section of output.split(/^(?=diff --git )/mu)) {
    const file = FILE_HEADER.exec(section)?.groups?.file;
    if (file) {
      diffs.set(file, section);
    }
  }
  return diffs;
};

const readLatest = async (root: string) => {
  const { eval: evaluation, test } = await readResults(root);
  return { evals: evaluation?.results ?? [], tests: test?.results ?? [] };
};

export const registerReport = (program: Command) =>
  program
    .command("report")
    .description(
      "Print a Markdown summary of changed definitions, for pull request comments."
    )
    .option("--base <ref>", "the git ref to compare against", "origin/main")
    .option("-c, --config <path>", "the config file")
    .action(async (options: ReportOptions) => {
      const project = await loadProject(cwd(), options);
      const { root } = project.config;
      const { snapshots } = buildSnapshots(project, { determinism: false });
      const ids = new Set(await changedIds(project, snapshots, options.base));
      const entries = buildManifest(
        project.definitions,
        snapshots
      ).definitions.filter((entry) => ids.has(entry.id));
      const embeds = new Map(
        snapshots.map((snapshot) => [snapshot.id, snapshot.embeds])
      );
      const fileOf = (id: string) =>
        path
          .relative(root, snapshotFile(project.config, snapshots, id))
          .split(path.sep)
          .join("/");
      const files = entries.map((entry) => fileOf(entry.id));
      const [usage, { evals, tests }, removed, diffsByFile] = await Promise.all(
        [
          findUsages(project, embeds),
          readLatest(root),
          removedSince(project, options.base),
          snapshotDiffs(root, options.base, files),
        ]
      );

      write(
        buildReport({
          base: options.base,
          diffs: Object.fromEntries(
            entries.map((entry) => [
              entry.id,
              diffsByFile.get(fileOf(entry.id)) ?? "",
            ])
          ),
          entries,
          evals,
          removed,
          tests,
          ...(usage ? { renderedIn: usage.usages } : {}),
        })
      );
    });
