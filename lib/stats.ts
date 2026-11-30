import { getStargazersCount } from "@/lib/github";
import { getNpmStats, STATS_PACKAGES } from "@/lib/npm-stats";
import type { NpmStats } from "@/lib/npm-stats";
import registry from "@/registry.json";

/** The /stats page's copy, shared by the page and its Markdown version. */
export const STATS = {
  description:
    "npm downloads, releases, and GitHub stars for @copybook/core and @copybook/cli, from the public npm registry.",
  path: "/stats",
  title: "Stats",
} as const;

/** How many components the shadcn registry serves. */
export const registryItemCount = registry.items.length;

const EXACT = new Intl.NumberFormat("en-US");
const DAY_LONG = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
  year: "numeric",
});

export const formatDay = (day: string) =>
  DAY_LONG.format(new Date(`${day}T00:00:00Z`));

const exact = (value: number | null) =>
  value === null ? "unknown" : EXACT.format(value);

const statsBody = (stats: NpmStats, stars: number | null) => {
  const [core] = stats.packages;
  const packageRows = stats.packages.map(
    (pkg) =>
      `| \`${pkg.name}\` | ${pkg.latestVersion ?? "unknown"} | ${exact(pkg.lastWeekDownloads)} | ${EXACT.format(pkg.totalDownloads)} |`
  );
  const dayRows = stats.daily.map(
    (entry) => `| ${entry.day} | ${EXACT.format(entry.downloads)} |`
  );
  return `- Downloads since ${formatDay(stats.firstPublishedDay)}: ${EXACT.format(stats.totalDownloads)}
- Downloads in the last 7 days: ${exact(stats.lastWeekDownloads)}
- Latest version: ${core?.latestVersion ?? "unknown"}
- Stable releases: ${core ? EXACT.format(core.versionCount) : "unknown"}
- Components in the shadcn registry: ${EXACT.format(registryItemCount)}
- GitHub stars: ${exact(stars)}

## By package

| Package | Latest | Last 7 days | Total |
| --- | --- | --- | --- |
${packageRows.join("\n")}

## Downloads per day

Both packages added together. npm fills in a day's total some hours after it ends, so the last day or two arrive late.

| Day | Downloads |
| --- | --- |
${dayRows.join("\n")}
`;
};

/** The /stats page as Markdown, for agents. */
export const statsMarkdown = async () => {
  const [stats, stars] = await Promise.all([
    getNpmStats(),
    getStargazersCount(),
  ]);
  const packages = STATS_PACKAGES.map((name) => `\`${name}\``).join(" and ");
  const body = stats
    ? statsBody(stats, stars)
    : "The npm registry didn't answer, so the numbers are unavailable until the next hourly refresh.\n";
  return `# Copybook stats

> ${STATS.description}

Public usage numbers for ${packages}. Download counts include continuous integration and mirrors, so they measure downloads, not people. The numbers refresh hourly.

${body}`;
};
