import type { RemovedDefinition } from "./changes";
import type { EvalResult } from "./eval/types";
import type { ManifestEntry } from "./manifest";
import type { TestResult } from "./test/types";

export interface ReportInput {
  base: string;
  /** Snapshot diff per changed id, from git. */
  diffs: Record<string, string>;
  entries: readonly ManifestEntry[];
  /** The latest eval results, from `copybook eval`. */
  evals?: readonly EvalResult[];
  /** Definitions removed since `base` without an alias. */
  removed?: readonly RemovedDefinition[];
  /** Files that render each id, when usage scanning is configured. */
  renderedIn?: Record<string, string[]>;
  tests?: readonly TestResult[];
}

/** Hidden in the comment, so CI can find and update its own comment. */
export const REPORT_MARKER = "<!-- copybook-report -->";

const escapeCell = (text: string) => text.replaceAll("|", String.raw`\|`);

const testSummary = (results: readonly TestResult[]) => {
  if (results.length === 0) {
    return "—";
  }
  const failed = results.filter((result) => result.status === "fail").length;
  const passed = results.filter((result) => result.status === "pass").length;
  return failed > 0
    ? `❌ ${failed} failed, ${passed} passed`
    : `✅ ${passed} passed`;
};

const fenceFor = (content: string) => {
  let ticks = "```";
  while (content.includes(ticks)) {
    ticks += "`";
  }
  return ticks;
};

/** One line for a removed definition: its id, and its file and URL. */
const removedLine = ({ file, id, url }: RemovedDefinition) => {
  const details = [
    ...(file ? [`\`${file}\``] : []),
    ...(url ? [`served at \`${url}\`, which no longer works`] : []),
  ];
  return `- \`${id}\`${details.length > 0 ? `: ${details.join(", ")}` : ""}`;
};

/** The removed definitions, with what to do about a rename. */
const removedSection = (base: string, removed: readonly RemovedDefinition[]) =>
  removed.length === 0
    ? []
    : [
        "",
        `### Removed since \`${base}\``,
        "",
        ...removed.map(removedLine),
        "",
        "If one was renamed, add its old id to the new definition's `aliases`.",
      ];

const EVAL_ICONS: Record<EvalResult["status"], string> = {
  cached: "➖ unchanged",
  fail: "❌ failed",
  pass: "✅ passed",
  skip: "⏭️ skipped",
};

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

const engineName = (result: EvalResult) =>
  result.engine === "gauge" ? "Gauge" : "Copybook";

const agentName = (result: EvalResult) => result.agent.replace(/^gauge:/u, "");

/** Each failed trial's failing checks, with the judge's reasoning. */
const evalFailures = (result: EvalResult) =>
  result.trials
    .filter((trial) => !trial.passed)
    .flatMap((trial) => {
      const failed = trial.assertions.filter((assertion) => !assertion.passed);
      const prefix = `- \`${result.id}\` · ${agentName(result)} · trial ${trial.trial}`;
      if (failed.length === 0) {
        return [`${prefix}: ${escapeCell(trial.error ?? "failed")}`];
      }
      return failed.map(
        (assertion) =>
          `${prefix}: **${escapeCell(assertion.name)}**${assertion.message ? ` ${escapeCell(assertion.message)}` : ""}`
      );
    });

/** Agent eval results for the changed prompts: a table, then what failed. */
const evalSection = (
  entries: readonly ManifestEntry[],
  evals: readonly EvalResult[]
) => {
  const hashes = new Map(entries.map((entry) => [entry.id, entry.hash]));
  const results = evals.filter((result) => hashes.has(result.id));
  // A result recorded before the prompt last changed says nothing about
  // this version, so it's labeled rather than passed off as current.
  const stale = (result: EvalResult) => {
    const hash = hashes.get(result.id);
    return Boolean(result.contentHash && hash && result.contentHash !== hash);
  };
  if (results.length === 0) {
    return [];
  }
  const failures = results
    .filter((result) => !stale(result))
    .flatMap(evalFailures);
  return [
    "",
    "### Agent evals",
    "",
    "| Prompt | Agent | Engine | Pass rate | Result |",
    "| --- | --- | --- | --- | --- |",
    ...results.map(
      (result) =>
        `| \`${result.id}\` | ${agentName(result)} | ${engineName(result)} | ${result.trials.length > 0 ? `${percent(result.passRate)} of ${result.trials.length}, needs ${percent(result.threshold)}` : "—"} | ${EVAL_ICONS[result.status]}${result.reason ? ` (${escapeCell(result.reason)})` : ""}${stale(result) ? " · from an earlier version of this prompt" : ""} |`
    ),
    ...(failures.length > 0 ? ["", "**What failed**", "", ...failures] : []),
  ];
};

/** A Markdown summary of the definitions a pull request changes. */
export const buildReport = ({
  base,
  diffs,
  entries,
  evals = [],
  removed = [],
  renderedIn = {},
  tests = [],
}: ReportInput) => {
  const lines = [REPORT_MARKER, "## Copybook", ""];
  if (entries.length === 0) {
    lines.push(
      removed.length === 0
        ? `No rendered snippets or prompts changed since \`${base}\`.`
        : `No rendered snippets or prompts changed since \`${base}\`, but some were removed.`,
      ...removedSection(base, removed)
    );
    return `${lines.join("\n")}\n`;
  }

  const count = entries.length;
  lines.push(
    `**${count} definition${count === 1 ? "" : "s"} changed** since \`${base}\`. Review the rendered output below.`,
    "",
    "| Definition | Kind | Placements | Rendered in | Tests |",
    "| --- | --- | --- | --- | --- |"
  );
  for (const entry of entries) {
    const files = renderedIn[entry.id] ?? [];
    lines.push(
      `| \`${entry.id}\` | ${entry.kind} | ${escapeCell(entry.placements.join(", ") || "—")} | ${escapeCell(files.join(", ") || "—")} | ${testSummary(tests.filter((result) => result.id === entry.id))} |`
    );
  }
  lines.push(...evalSection(entries, evals));

  for (const entry of entries) {
    const diff = diffs[entry.id]?.trim();
    if (!diff) {
      continue;
    }
    const fence = fenceFor(diff);
    lines.push(
      "",
      `<details><summary><code>${entry.id}</code></summary>`,
      "",
      `${fence}diff`,
      diff,
      fence,
      "",
      "</details>"
    );
  }
  lines.push(...removedSection(base, removed));
  return `${lines.join("\n")}\n`;
};
