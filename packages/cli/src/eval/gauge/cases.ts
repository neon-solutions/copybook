import type { ParamsShape } from "@copybook/core";

import type { GaugeAgent, GaugeEvalOptions } from "../define";

/** Gauge's ids for the agents it runs locally. */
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

/** Gauge accepts at most this many cases in one `--apply` spec. */
export const MAX_CASES = 20;
const MAX_KEY = 64;
const MAX_SAMPLES = 50;

export interface GaugeCase {
  config: {
    agents: { agent: string; models: string[] }[];
    inputs?: string[];
    repoRef?: string;
    repoUrl?: string;
    sampleCount?: number;
  };
  criteria: { name: string; rubric: string }[];
  key: string;
  prompt: string;
}

export interface GaugeCaseSpec {
  cases: GaugeCase[];
  version: 2;
}

export interface CaseInput {
  agents: readonly GaugeAgent[];
  /** The Copybook prompt id. */
  id: string;
  options: GaugeEvalOptions<ParamsShape>;
  /** The rendered prompt text. */
  prompt: string;
  trials: number;
}

/** A lowercase kebab-case key Gauge accepts, unique among `taken`. */
export const caseKey = (id: string, taken: ReadonlySet<string>) => {
  const base =
    id
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/gu, "-")
      .replaceAll(/^-+|-+$/gu, "")
      .slice(0, MAX_KEY - 4)
      .replaceAll(/-+$/gu, "") || "prompt";
  let key = base;
  for (let n = 2; taken.has(key); n += 1) {
    key = `${base}-${n}`;
  }
  return key;
};

const toCase = (input: CaseInput, key: string): GaugeCase => {
  const { options } = input;
  const models = [...(options.models ?? [])];
  return {
    config: {
      agents: input.agents.map((agent) => ({
        agent: GAUGE_AGENTS[agent],
        models,
      })),
      sampleCount: Math.min(Math.max(1, input.trials), MAX_SAMPLES),
      ...(options.inputs?.length ? { inputs: [...options.inputs] } : {}),
      ...(options.repo
        ? {
            repoUrl: options.repo.url,
            ...(options.repo.ref ? { repoRef: options.repo.ref } : {}),
          }
        : {}),
    },
    criteria: options.criteria.map(({ name, rubric }) => ({ name, rubric })),
    key,
    prompt: input.prompt,
  };
};

/**
 * Gauge case specs for these prompts, split into batches Gauge accepts,
 * and the prompt id behind each case key.
 */
export const buildCaseSpecs = (inputs: readonly CaseInput[]) => {
  const ids = new Map<string, string>();
  const cases = inputs.map((input) => {
    const key = caseKey(input.id, new Set(ids.keys()));
    ids.set(key, input.id);
    return toCase(input, key);
  });
  const specs: GaugeCaseSpec[] = [];
  for (let start = 0; start < cases.length; start += MAX_CASES) {
    specs.push({ cases: cases.slice(start, start + MAX_CASES), version: 2 });
  }
  return { ids, specs };
};
