import { execFile } from "node:child_process";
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

const snapshotDiff = async (root: string, base: string, file: string) => {
  const result = await run("git", ["diff", "--no-color", base, "--", file], {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
  }).catch(() => null);
  return result?.stdout ?? "";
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
      const [usage, { evals, tests }, removed, diffs] = await Promise.all([
        findUsages(project, embeds),
        readLatest(root),
        removedSince(project, options.base),
        Promise.all(
          entries.map(async (entry) => [
            entry.id,
            await snapshotDiff(
              root,
              options.base,
              snapshotFile(project.config, snapshots, entry.id)
            ),
          ])
        ),
      ]);

      write(
        buildReport({
          base: options.base,
          diffs: Object.fromEntries(diffs),
          entries,
          evals,
          removed,
          tests,
          ...(usage ? { renderedIn: usage.usages } : {}),
        })
      );
    });
