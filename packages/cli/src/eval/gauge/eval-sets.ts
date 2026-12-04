import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { ParamsShape } from "@copybook/core";

import type { GaugeAgent, GaugeEvalOptions } from "../define";
import type { GaugeCli } from "./cli";

/** Gauge's ids for the agents it runs. */
export const GAUGE_AGENTS: Record<GaugeAgent, string> = {
  "claude-code": "CLAUDE_CODE",
  codex: "CODEX_CLI",
  opencode: "OPENCODE",
  pi: "PI",
};

export const agentFromGauge = (id: string): GaugeAgent | undefined =>
  (Object.entries(GAUGE_AGENTS) as [GaugeAgent, string][]).find(
    ([, gauge]) => gauge === id
  )?.[0];

/** Marks every eval set Copybook manages. */
export const COPYBOOK_TAG = "copybook";
const NAME_SEPARATOR = " · ";
const MAX_SAMPLES = 50;

/**
 * The eval set's name: the prompt id first, so a list sorted by name groups
 * prompts by area, then its title. The id is how Copybook finds it again.
 */
export const evalSetName = (id: string, title?: string) =>
  title ? `${id}${NAME_SEPARATOR}${title}` : id;

export const ownsEvalSet = (name: string, id: string) =>
  name === id || name.startsWith(`${id}${NAME_SEPARATOR}`);

/**
 * Tags that organize the eval set in Gauge: `copybook`, the area from the
 * id's first segment, each placement, then the spec's own tags.
 */
export const evalSetTags = (
  id: string,
  placements: readonly string[],
  extra: readonly string[] = []
) => {
  const [area] = id.split(".");
  return [
    ...new Set(
      [COPYBOOK_TAG, area, ...placements, ...extra]
        .map((tag) => tag?.trim() ?? "")
        .filter(Boolean)
    ),
  ];
};

/** What the eval set in Gauge should look like for one prompt. */
export interface EvalSetSpec {
  agents: { agent: GaugeAgent; models: string[] }[];
  criteria: { name: string; rubric: string }[];
  id: string;
  journey?: string;
  name: string;
  prompt: string;
  repoRef?: string;
  repoUrl?: string;
  sampleCount: number;
  tags: string[];
}

export const evalSetSpec = ({
  id,
  options,
  placements,
  prompt,
  title,
}: {
  id: string;
  options: GaugeEvalOptions<ParamsShape>;
  placements: readonly string[];
  prompt: string;
  title?: string;
}): EvalSetSpec => ({
  agents: options.agents.map((agent) => ({
    agent,
    models: [...(options.models ?? [])],
  })),
  criteria: options.criteria.map(({ name, rubric }) => ({ name, rubric })),
  id,
  name: options.name ?? evalSetName(id, title),
  prompt,
  sampleCount: Math.min(Math.max(1, options.trials ?? 1), MAX_SAMPLES),
  tags: evalSetTags(id, placements, options.tags),
  ...(options.journey ? { journey: options.journey } : {}),
  ...(options.repo ? { repoUrl: options.repo.url } : {}),
  ...(options.repo?.ref ? { repoRef: options.repo.ref } : {}),
});

/** An eval set as `gauge eval list -o json` prints it. */
export interface SavedEvalSet {
  agents?: { agent: string; models?: string[] }[];
  criteria?: { id: string; name: string; rubric: string }[];
  id: string;
  journey?: string | { id?: string; name?: string } | null;
  name: string;
  promptText?: string;
  repoRef?: string | null;
  repoUrl?: string | null;
  sampleCount?: number;
  tags?: string[];
}

/** The workspace's eval sets. Local Gauge prints a list, hosted a page of items. */
export const listEvalSets = async (cli: GaugeCli) => {
  const listed = await cli.json<SavedEvalSet[] | { items?: SavedEvalSet[] }>([
    "eval",
    "list",
  ]);
  return Array.isArray(listed) ? listed : (listed.items ?? []);
};

const agentFlag = ({ agent, models }: EvalSetSpec["agents"][number]) =>
  models.length > 0 ? `${agent}:${models.join(",")}` : agent;

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const journeySlug = (value: string) =>
  value
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");

/**
 * Hosted Gauge returns a journey's display name, such as "Activation /
 * Cross-sell", for the `activation-cross-sell` a spec names, and takes a
 * custom journey by id or name.
 */
const sameJourney = (saved: SavedEvalSet["journey"], journey: string) => {
  const names = typeof saved === "string" ? [saved] : [saved?.id, saved?.name];
  const slug = journeySlug(journey);
  return names.some(
    (name) =>
      typeof name === "string" &&
      (name === journey || (slug !== "" && journeySlug(name) === slug))
  );
};

/** Criteria for `--criteria-file`, keeping the ids of criteria whose name is unchanged. */
const criteriaWithIds = (spec: EvalSetSpec, saved?: SavedEvalSet) =>
  spec.criteria.map((criterion) => {
    const id = saved?.criteria?.find(
      (item) => item.name === criterion.name
    )?.id;
    return id ? { id, ...criterion } : criterion;
  });

const criteriaChanged = (spec: EvalSetSpec, saved: SavedEvalSet) =>
  !sameList(
    spec.criteria.map((criterion) => `${criterion.name}\n${criterion.rubric}`),
    (saved.criteria ?? []).map(
      (criterion) => `${criterion.name}\n${criterion.rubric}`
    )
  );

const agentsChanged = (spec: EvalSetSpec, saved: SavedEvalSet) =>
  !sameList(
    spec.agents.map(
      (agent) => `${GAUGE_AGENTS[agent.agent]}:${agent.models.join(",")}`
    ),
    (saved.agents ?? []).map(
      (agent) => `${agent.agent}:${(agent.models ?? []).join(",")}`
    )
  );

const repoFlags = (spec: EvalSetSpec, saved: SavedEvalSet) => {
  const flags: string[] = [];
  if ((saved.repoUrl ?? undefined) !== spec.repoUrl) {
    flags.push(...(spec.repoUrl ? ["--repo", spec.repoUrl] : ["--clear-repo"]));
  }
  if (spec.repoUrl && (saved.repoRef ?? undefined) !== spec.repoRef) {
    flags.push(...(spec.repoRef ? ["--ref", spec.repoRef] : ["--clear-ref"]));
  }
  return flags;
};

/**
 * `gauge eval edit` flags that bring `saved` in line with `spec`, or none
 * when it already matches. Gauge starts a new revision when the prompt,
 * criteria, or repo change, so a prompt's history spans its versions.
 * A journey set by hand in Gauge stays unless the spec names one.
 */
export const editFlags = (
  spec: EvalSetSpec,
  saved: SavedEvalSet,
  files: { criteria: string; prompt: string },
  hosted: boolean
) => {
  const flags: string[] = [];
  if (saved.name !== spec.name) {
    flags.push("--name", spec.name);
  }
  if ((saved.promptText ?? "").trim() !== spec.prompt.trim()) {
    flags.push("--file", files.prompt);
  }
  if (criteriaChanged(spec, saved)) {
    flags.push("--criteria-file", files.criteria);
  }
  if (agentsChanged(spec, saved)) {
    flags.push(
      ...spec.agents.flatMap((agent) => ["--agent", agentFlag(agent)])
    );
  }
  if ((saved.sampleCount ?? 1) !== spec.sampleCount) {
    flags.push("--samples", String(spec.sampleCount));
  }
  if (
    !sameList([...(saved.tags ?? [])].toSorted(), [...spec.tags].toSorted())
  ) {
    flags.push(...spec.tags.flatMap((tag) => ["--tag", tag]));
  }
  flags.push(...repoFlags(spec, saved));
  if (hosted && spec.journey && !sameJourney(saved.journey, spec.journey)) {
    flags.push("--journey", spec.journey);
  }
  return flags;
};

const createFlags = (
  spec: EvalSetSpec,
  files: { criteria: string; prompt: string },
  hosted: boolean
) => [
  "--name",
  spec.name,
  "--file",
  files.prompt,
  "--criteria-file",
  files.criteria,
  ...spec.agents.flatMap((agent) => ["--agent", agentFlag(agent)]),
  "--samples",
  String(spec.sampleCount),
  ...spec.tags.flatMap((tag) => ["--tag", tag]),
  ...(spec.repoUrl ? ["--repo", spec.repoUrl] : []),
  ...(spec.repoUrl && spec.repoRef ? ["--ref", spec.repoRef] : []),
  // Journeys are hosted only; locally the tags do the organizing.
  ...(hosted && spec.journey ? ["--journey", spec.journey] : []),
];

export type SyncAction = "created" | "unchanged" | "updated";

/**
 * Creates the prompt's eval set in Gauge, or updates the one Copybook made
 * before, and returns its id.
 */
export const syncEvalSet = async (
  cli: GaugeCli,
  spec: EvalSetSpec,
  saved: readonly SavedEvalSet[],
  { directory, hosted }: { directory: string; hosted: boolean }
): Promise<{ action: SyncAction; id: string }> => {
  const existing = saved.find((set) => ownsEvalSet(set.name, spec.id));
  const slug = spec.id.replaceAll(/[^\w.-]+/gu, "-");
  const files = {
    criteria: path.join(directory, `${slug}.criteria.json`),
    prompt: path.join(directory, `${slug}.prompt.md`),
  };
  await writeFile(files.prompt, spec.prompt);
  await writeFile(
    files.criteria,
    JSON.stringify(criteriaWithIds(spec, existing), null, 2)
  );
  if (!existing) {
    const created = await cli.json<{ id: string }>([
      "eval",
      "create",
      ...createFlags(spec, files, hosted),
    ]);
    return { action: "created", id: created.id };
  }
  const flags = editFlags(spec, existing, files, hosted);
  if (flags.length === 0) {
    return { action: "unchanged", id: existing.id };
  }
  await cli.json(["eval", "edit", existing.id, ...flags]);
  return { action: "updated", id: existing.id };
};
