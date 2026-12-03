import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  InputValues,
  ParamsShape,
  PromptDefinition,
} from "@copybook/core";

import type { Fixture } from "../test/define";
import { exec } from "../test/exec";
import type { ExecResult } from "../test/exec";
import type { AgentAdapter, AgentRun } from "./adapters";
import type { Shim, ShimCall } from "./shims";

export const EVAL = Symbol.for("copybook.eval");

export interface AssertContext {
  agent: AgentRun;
  /** Every call to a shimmed binary, in order. */
  calls: ShimCall[];
  cwd: string;
  env: Record<string, string>;
}

export interface AssertResult {
  message?: string;
  passed: boolean;
}

export interface Assertion {
  check: (context: AssertContext) => AssertResult | Promise<AssertResult>;
  name: string;
}

const matches = (line: string, pattern: RegExp | string) =>
  typeof pattern === "string" ? line.includes(pattern) : pattern.test(line);

const describePattern = (pattern: RegExp | string) =>
  typeof pattern === "string" ? JSON.stringify(pattern) : String(pattern);

const callList = (calls: readonly ShimCall[]) =>
  calls.length === 0
    ? "no shimmed commands ran"
    : `ran: ${calls.map((call) => call.line).join(" | ")}`;

/** A shimmed command matching `pattern` ran. */
export const ran = (pattern: RegExp | string): Assertion => ({
  check: ({ calls }) => {
    const passed = calls.some((call) => matches(call.line, pattern));
    return passed ? { passed } : { message: callList(calls), passed };
  },
  name: `ran ${describePattern(pattern)}`,
});

/** No shimmed command matching `pattern` ran. */
export const notRan = (pattern: RegExp | string): Assertion => ({
  check: ({ calls }) => {
    const call = calls.find((item) => matches(item.line, pattern));
    return call
      ? { message: `ran ${call.line}`, passed: false }
      : { passed: true };
  },
  name: `didn't run ${describePattern(pattern)}`,
});

/** Shimmed commands matching each pattern ran in this order (others may run in between). */
export const ranInOrder = (
  patterns: readonly (RegExp | string)[]
): Assertion => ({
  check: ({ calls }) => {
    let next = 0;
    for (const call of calls) {
      const pattern = patterns[next];
      if (pattern !== undefined && matches(call.line, pattern)) {
        next += 1;
      }
    }
    const missing = patterns[next];
    return missing === undefined
      ? { passed: true }
      : {
          message: `never got to ${describePattern(missing)}; ${callList(calls)}`,
          passed: false,
        };
  },
  name: `ran in order: ${patterns.map(describePattern).join(", ")}`,
});

/** A file exists in the sandbox. */
export const fileExists = (file: string): Assertion => ({
  check: ({ cwd }) => ({ passed: existsSync(path.join(cwd, file)) }),
  name: `${file} exists`,
});

/** A file in the sandbox matches `pattern`. */
export const fileContains = (
  file: string,
  pattern: RegExp | string
): Assertion => ({
  check: async ({ cwd }) => {
    const content = await readFile(path.join(cwd, file), "utf-8").catch(
      () => null
    );
    if (content === null) {
      return { message: `${file} doesn't exist`, passed: false };
    }
    return { passed: matches(content, pattern) };
  },
  name: `${file} contains ${describePattern(pattern)}`,
});

/** A shell command run in the sandbox after the agent finishes exits with `exitCode`. */
export const succeeds = (
  command: string,
  options: { exitCode?: number; timeoutMs?: number } = {}
): Assertion => ({
  check: async ({ cwd, env }) => {
    const result: ExecResult = await exec(
      "bash",
      ["-eo", "pipefail", "-c", command],
      {
        cwd,
        env,
        timeoutMs: options.timeoutMs ?? 5 * 60_000,
      }
    );
    const expected = options.exitCode ?? 0;
    return result.code === expected
      ? { passed: true }
      : {
          message: `exited with ${result.code}: ${result.output.trim().split("\n").slice(-10).join("\n")}`,
          passed: false,
        };
  },
  name: `\`${command}\` succeeds`,
});

/** A custom check. */
export const assertThat = (
  name: string,
  check: Assertion["check"]
): Assertion => ({ check, name });

export interface CopybookEvalOptions<S extends ParamsShape, V> {
  /** Agents by name (`claude-code`, `codex`, `literal`) or adapters. */
  agents: readonly (AgentAdapter | string)[];
  assert: readonly Assertion[];
  /** Copybook's own runner, the default. */
  engine?: "copybook";
  /** Extra environment variables for the agent and assertions. */
  env?: Record<string, string>;
  fixture?: Fixture<V>;
  /** Passed to adapters that support a per-run spend cap. */
  maxCostUsd?: number;
  params?: (fixture: V) => Partial<InputValues<S>>;
  /** The share of trials that must pass. Defaults to 1. */
  passRate?: number;
  sandbox?: {
    /** A directory, relative to the config, copied into each trial's sandbox. */
    template?: string;
  };
  /** Binaries to record (and optionally stub) during the agent run. */
  shims?: Readonly<Record<string, Shim>>;
  timeoutMs?: number;
  /** How many times each agent runs the prompt. Defaults to 1. */
  trials?: number;
}

/** The coding agents Gauge runs locally. */
export type GaugeAgent = "claude-code" | "codex" | "opencode" | "pi";

/** One success criterion, judged from the run's transcript and diff. */
export interface GaugeCriterion {
  name: string;
  /**
   * What to verify, with any reference facts the judge needs. It doesn't
   * see the prompt's source or your repo, only the run.
   */
  rubric: string;
}

/**
 * Hosted Gauge's agent journeys: the goal an agent has with the product.
 * A workspace can add its own, so any name works.
 */
export const GAUGE_JOURNEYS = [
  "onboarding",
  "implementation",
  "product-workflows",
  "activation-cross-sell",
  "maintenance",
] as const;

export type GaugeJourney = (typeof GAUGE_JOURNEYS)[number];

export interface GaugeEvalOptions<S extends ParamsShape> {
  agents: readonly GaugeAgent[];
  criteria: readonly GaugeCriterion[];
  /** Runs the prompt through Gauge, in Docker, instead of Copybook's runner. */
  engine: "gauge";
  /** Names of inputs in the project's `gauge.json`, such as a skill or docs. */
  inputs?: readonly string[];
  /**
   * Where hosted Gauge files the eval: install and sign-up is `onboarding`,
   * a feature built with the product is `implementation`, one workflow in
   * the product is `product-workflows`, an upgrade or a second product is
   * `activation-cross-sell`, and fixing or migrating is `maintenance`.
   * A workspace's custom journey works too. Local Gauge has no journeys;
   * the tags organize it there. See `GAUGE_JOURNEYS`.
   */
  journey?: string;
  /** Model pins for every agent. Each agent's default when omitted. */
  models?: readonly string[];
  /** The eval set's name in Gauge. Defaults to the prompt id, then its title. */
  name?: string;
  params?: () => Partial<InputValues<S>>;
  /** The share of trials that must pass. Defaults to 1. */
  passRate?: number;
  /** A public repo Gauge clones as the agent's starting directory. Empty otherwise. */
  repo?: { ref?: string; url: string };
  /**
   * Tags on the eval set, after the ones Copybook adds: `copybook`, the
   * area from the id's first segment, and each placement.
   */
  tags?: readonly string[];
  timeoutMs?: number;
  /** How many sessions Gauge runs per agent. Defaults to 1. */
  trials?: number;
}

export type EvalOptions<S extends ParamsShape, V> =
  | CopybookEvalOptions<S, V>
  | GaugeEvalOptions<S>;

export type EvalEngine = "copybook" | "gauge";

export interface EvalSpec {
  readonly [EVAL]: true;
  readonly id: string;
  readonly options: EvalOptions<ParamsShape, unknown>;
}

/** Evaluates a prompt by giving it to coding agents and checking what they did. */
export const defineEval = <S extends ParamsShape, V = undefined>(
  /** The prompt, or its id, such as a Markdown prompt's `site.prompts.setup`. */
  prompt: PromptDefinition<S> | string,
  options: NoInfer<EvalOptions<S, V>> & { fixture?: Fixture<V> }
): EvalSpec => {
  const id = typeof prompt === "string" ? prompt : prompt.id;
  const { engine } = options as { engine?: unknown };
  if (engine !== undefined && engine !== "copybook" && engine !== "gauge") {
    throw new Error(
      `The eval for "${id}" has engine ${JSON.stringify(engine)}. Use "copybook" or "gauge".`
    );
  }
  return Object.freeze({
    [EVAL]: true as const,
    id,
    options: options as EvalOptions<ParamsShape, unknown>,
  });
};

export const isEvalSpec = (value: unknown): value is EvalSpec =>
  typeof value === "object" && value !== null && EVAL in value;

export const engineOf = (spec: EvalSpec): EvalEngine =>
  spec.options.engine ?? "copybook";

export const isGaugeSpec = (
  spec: EvalSpec
): spec is EvalSpec & { readonly options: GaugeEvalOptions<ParamsShape> } =>
  spec.options.engine === "gauge";
