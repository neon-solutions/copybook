import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

import type { Command } from "commander";

import { changedIds } from "../changes";
import { CopybookError } from "../errors";
import { engineOf } from "../eval/define";
import type { EvalEngine, EvalSpec } from "../eval/define";
import { appendHistory } from "../eval/history";
import { formatEvalResult, summarizeEvals } from "../eval/reporters";
import { runEvals } from "../eval/runner";
import type { EvalRunOptions } from "../eval/runner";
import { selectEvalTargets } from "../eval/select";
import { loadProject } from "../load";
import { formatNextActions, nextActions } from "../next-actions";
import {
  colors as pc,
  cwd,
  env,
  setExitCode,
  write,
  writeError,
  writeJson,
} from "../output";
import { writeResults } from "../results";
import { loadEvalSpecs } from "../test/load";
import { buildSnapshots } from "../validate";

interface EvalCommandOptions {
  agent?: string[];
  base: string;
  budgetUsd?: string;
  changed?: boolean;
  config?: string;
  engine?: string;
  force?: boolean;
  historyDir?: string;
  hosted?: boolean;
  json?: boolean;
  only?: string[];
  trials?: string;
  unsafeLocal?: boolean;
}

const gitSha = async (root: string) => {
  const result = await promisify(execFile)("git", ["rev-parse", "HEAD"], {
    cwd: root,
  }).catch(() => null);
  return result?.stdout.trim();
};

const UNSAFE_MESSAGE = `Copybook-engine evals give coding agents full permissions in a sandbox directory, which isn't isolated from your machine.
Run them in CI (CI=true), or pass --unsafe-local if you accept that. Gauge evals (--engine gauge) run agents in Docker, so they also run locally.`;

/**
 * The specs this run can evaluate. Outside CI only Gauge specs run, since
 * Gauge sandboxes agents in Docker; Copybook-engine specs are skipped with a
 * warning, or the run stops when nothing else is left.
 */
export const selectSpecs = (
  loaded: readonly EvalSpec[],
  engine: EvalEngine | undefined,
  trusted: boolean
) => {
  const specs = engine
    ? loaded.filter((spec) => engineOf(spec) === engine)
    : [...loaded];
  if (trusted) {
    return { engineWarnings: [], specs };
  }
  const local = specs.filter((spec) => engineOf(spec) === "gauge");
  // Refuse when nothing Gauge is left, as before engines existed, except
  // for `--engine gauge` in a project with no Gauge evals: that's not a
  // safety problem, so it just runs nothing.
  if (local.length === 0 && (specs.length > 0 || engine === undefined)) {
    throw new CopybookError("EVAL_OUTSIDE_CI", UNSAFE_MESSAGE);
  }
  const skipped = specs.length - local.length;
  const engineWarnings =
    skipped > 0
      ? [
          `Skipped ${skipped} Copybook-engine eval${skipped === 1 ? "" : "s"}: they run only in CI or with --unsafe-local. Gauge evals ran.`,
        ]
      : [];
  return { engineWarnings, specs: local };
};

const ENGINES: ReadonlySet<string> = new Set<EvalEngine>(["copybook", "gauge"]);

const parseEngine = (value: string | undefined): EvalEngine | undefined => {
  if (value === undefined) {
    return;
  }
  if (!ENGINES.has(value)) {
    throw new CopybookError(
      "INVALID_OPTION",
      `--engine must be copybook or gauge, got "${value}".`
    );
  }
  return value as EvalEngine;
};

/** Positive integer ≥ 1 for options such as `--trials`. */
const parsePositiveInt = (flag: string, value: string): number => {
  const n = Number(value);
  if (!(value.trim() !== "" && Number.isInteger(n) && n >= 1)) {
    throw new CopybookError(
      "INVALID_OPTION",
      `${flag} must be an integer >= 1, got "${value}".`
    );
  }
  return n;
};

/** Non-negative finite number for `--budget-usd`. */
const parseBudgetUsd = (value: string): number => {
  const n = Number(value);
  if (!(value.trim() !== "" && Number.isFinite(n) && n >= 0)) {
    throw new CopybookError(
      "INVALID_OPTION",
      `--budget-usd must be a number >= 0, got "${value}".`
    );
  }
  return n;
};

/** `runEvals` options that come straight from flags. */
const runFlags = (options: EvalCommandOptions): Partial<EvalRunOptions> => ({
  ...(options.agent ? { agents: options.agent } : {}),
  ...(options.budgetUsd === undefined
    ? {}
    : { budgetUsd: parseBudgetUsd(options.budgetUsd) }),
  ...(options.force ? { force: true } : {}),
  ...(options.json
    ? {}
    : { onResult: (result) => write(formatEvalResult(result)) }),
  ...(options.trials === undefined
    ? {}
    : { trials: parsePositiveInt("--trials", options.trials) }),
});

export const registerEval = (program: Command) =>
  program
    .command("eval")
    .description("Give prompts to coding agents and check what they did.")
    .option("--only <ids...>", "only these prompt ids")
    .option("--agent <names...>", "only these agents")
    .option("--trials <n>", "override each eval's trial count")
    .option(
      "--budget-usd <amount>",
      "stop starting trials after spending this much"
    )
    .option("--changed", "only prompts whose output changed since --base")
    .option("--base <ref>", "the git ref to compare against", "HEAD")
    .option(
      "--history-dir <dir>",
      "append results to <dir>/<id>.jsonl, and skip prompts already evaluated"
    )
    .option("--force", "re-run prompts that history says are unchanged")
    .option(
      "--engine <name>",
      "only evals for this engine: copybook, or gauge (runs locally in Docker)"
    )
    .option("--hosted", "run Gauge evals on hosted Gauge, which judges them")
    .option("--json", "print the report as JSON")
    .option("--unsafe-local", "allow running outside CI")
    .option("-c, --config <path>", "the config file")
    .action(async (options: EvalCommandOptions) => {
      const engine = parseEngine(options.engine);
      const trusted = env().CI === "true" || options.unsafeLocal === true;
      if (engine === "copybook" && !trusted) {
        throw new CopybookError("EVAL_OUTSIDE_CI", UNSAFE_MESSAGE);
      }
      const project = await loadProject(cwd(), options);
      const { engineWarnings, specs } = selectSpecs(
        await loadEvalSpecs(project.config),
        engine,
        trusted
      );
      const { snapshots } = buildSnapshots(project, { determinism: false });
      const hashes = new Map(
        snapshots.map((snapshot) => [snapshot.id, snapshot.hash])
      );
      const changed = options.changed
        ? new Set(await changedIds(project, snapshots, options.base))
        : undefined;
      const selection = selectEvalTargets(project.definitions, specs, {
        hashes,
        ...(changed ? { changed } : {}),
        ...(options.only ? { only: new Set(options.only) } : {}),
      });
      const { targets } = selection;
      const warnings = [...engineWarnings, ...selection.warnings];
      const gauge = {
        ...project.config.gauge,
        ...(options.hosted ? { hosted: true } : {}),
      };

      const runId = randomBytes(4).toString("hex");
      const historyDir = options.historyDir
        ? path.resolve(options.historyDir)
        : undefined;
      const report = await runEvals(targets, {
        ...runFlags(options),
        gauge,
        ...(historyDir ? { historyDir } : {}),
        root: project.config.root,
        runId,
      });

      await writeResults(project.config.root, "eval", report);
      if (historyDir) {
        const sha = await gitSha(project.config.root);
        const finished = report.results.filter(
          (result) => result.status === "pass" || result.status === "fail"
        );
        await Promise.all(
          finished.map((result) =>
            appendHistory(historyDir, result, {
              date: report.finishedAt,
              runId,
              ...(sha ? { gitSha: sha } : {}),
            })
          )
        );
      }

      const failed = report.results.some((result) => result.status === "fail");
      if (failed) {
        setExitCode(1);
      }
      const next = nextActions([], { eval: report });
      if (options.json) {
        writeJson({
          ...report,
          next,
          ok: !failed,
          schemaVersion: 1,
          warnings,
        });
        return;
      }
      for (const warning of warnings) {
        writeError(`${pc.yellow("warning")} ${warning}`);
      }
      write(
        `\n${targets.length === 0 ? pc.dim("No evals selected.") : summarizeEvals(report)}`
      );
      for (const line of formatNextActions(next)) {
        writeError(line);
      }
    });
