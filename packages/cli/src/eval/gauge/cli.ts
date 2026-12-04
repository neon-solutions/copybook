import { existsSync } from "node:fs";
import path from "node:path";

import { exec } from "../../test/exec";
import type { ExecResult } from "../../test/exec";

/** Gauge's JSON can be large: a batch lists every session. */
const MAX_JSON = 8 * 1024 * 1024;

/**
 * Credentials and settings Gauge needs, passed through by name. Gauge mounts
 * agent credentials read-only into its Docker sessions.
 */
const PASSTHROUGH_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "FIREWORKS_API_KEY",
  "GAUGE_API_TOKEN",
  "GAUGE_API_URL",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "XDG_CONFIG_HOME",
] as const;

export interface GaugeSettings {
  /** Run on hosted Gauge, which judges runs itself and uses Gauge credits. */
  hosted?: boolean;
  /** The agent that judges local runs. Defaults to `claude-code`. */
  judge?: "claude-code" | "codex";
  /** A custom runtime image for local runs, derived from Gauge's. */
  runtimeImage?: string;
  /** Send Gauge's anonymous CLI telemetry. Off by default. */
  telemetry?: boolean;
}

export interface GaugeCli {
  /** Runs `gauge <args>` in the project root, adding the backend flag. */
  run: (
    args: readonly string[],
    options?: { input?: string; timeoutMs?: number }
  ) => Promise<ExecResult>;
  /** Like `run`, and parses stdout as JSON. Throws with Gauge's message on failure. */
  json: <T>(
    args: readonly string[],
    options?: { timeoutMs?: number }
  ) => Promise<T>;
}

export const gaugeEnv = (settings: Pick<GaugeSettings, "telemetry">) => {
  const env: Record<string, string> = {};
  for (const name of PASSTHROUGH_ENV) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  if (!settings.telemetry) {
    env.GAUGE_TELEMETRY_DISABLED = "1";
  }
  return env;
};

/**
 * The JSON value in `text`, skipping any progress or warning lines printed
 * before it. Tries each line that opens with `{` or `[`, from the first.
 */
export const parseJsonOutput = <T>(text: string): T => {
  const trimmed = text.trim();
  const starts = [0];
  for (const [index, char] of [...trimmed].entries()) {
    if ((char === "{" || char === "[") && trimmed[index - 1] === "\n") {
      starts.push(index);
    }
  }
  for (const start of starts) {
    try {
      return JSON.parse(trimmed.slice(start)) as T;
    } catch {
      // Not JSON from here; try the next line.
    }
  }
  throw new Error(`Gauge didn't print JSON: ${trimmed.slice(0, 200)}`);
};

/** An error for a `gauge` command that failed, with Gauge's own message. */
export const failure = (args: readonly string[], result: ExecResult) => {
  const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 800);
  const what = result.timedOut ? "timed out" : `exited ${result.code}`;
  return new Error(`gauge ${args.join(" ")} ${what}: ${detail}`);
};

export const createGaugeCli = ({
  command = "gauge",
  root,
  settings,
}: {
  command?: string;
  root: string;
  settings: Omit<GaugeSettings, "judge">;
}): GaugeCli => {
  const env = gaugeEnv(settings);
  const backend = settings.hosted ? "--hosted" : "--local";
  const run: GaugeCli["run"] = (args, options = {}) =>
    exec(command, [...args, backend], {
      cwd: root,
      env,
      maxOutput: MAX_JSON,
      timeoutMs: options.timeoutMs ?? 120_000,
      ...(options.input === undefined ? {} : { input: options.input }),
    });
  return {
    json: async <T>(
      args: readonly string[],
      options: { timeoutMs?: number } = {}
    ) => {
      const result = await run([...args, "-o", "json"], options);
      if (result.code !== 0 || result.timedOut) {
        throw failure(args, result);
      }
      return parseJsonOutput<T>(result.stdout);
    },
    run,
  };
};

/** The installed Gauge version, or undefined when the CLI isn't on PATH. */
export const gaugeVersion = async (command: string, root: string) => {
  const result = await exec(command, ["--version"], {
    cwd: root,
    env: { GAUGE_TELEMETRY_DISABLED: "1" },
    timeoutMs: 30_000,
  });
  return result.code === 0 ? result.stdout.trim().split("\n")[0] : undefined;
};

interface RuntimeInspection {
  problem?: { code?: string; hint?: string; message?: string };
  ready?: boolean;
}

/**
 * Why local runs can't start (no Docker, no runtime image), or undefined
 * when ready. It checks Gauge's own runtime; a custom `runtimeImage` is
 * checked by `gauge run` itself.
 */
export const localRuntimeProblem = async (
  cli: GaugeCli,
  settings: Pick<GaugeSettings, "runtimeImage">
): Promise<string | undefined> => {
  if (settings.runtimeImage) {
    return;
  }
  const result = await cli.run(["local", "runtime", "inspect", "-o", "json"]);
  let inspection: RuntimeInspection;
  try {
    inspection = parseJsonOutput<RuntimeInspection>(result.stdout);
  } catch {
    return `Gauge couldn't inspect its Docker runtime: ${(result.stderr || result.stdout).trim().slice(0, 300)}`;
  }
  if (inspection.ready) {
    return;
  }
  const { problem } = inspection;
  if (problem?.code === "docker_unavailable") {
    return `Docker isn't running. ${problem.hint ?? "Start Docker, then retry."}`;
  }
  const message = problem?.message ?? "Gauge's runtime isn't ready.";
  return `${message} ${problem?.hint ?? "Run gauge local runtime pull."}`.trim();
};

/**
 * Why hosted runs can't start, such as no Gauge login, or undefined when
 * Gauge says you're signed in.
 */
export const hostedProblem = async (
  cli: GaugeCli
): Promise<string | undefined> => {
  const result = await cli.run(["auth", "status", "-o", "json"]);
  if (result.timedOut) {
    // That says nothing about the account, so don't claim one is missing.
    return "Couldn't check your Gauge login: `gauge auth status` timed out. Check your connection, then retry.";
  }
  if (result.code === 0) {
    return;
  }
  // Gauge prints its JSON error on stderr.
  let message: string | undefined;
  for (const text of [result.stderr, result.stdout]) {
    try {
      message ??= parseJsonOutput<{ error?: { message?: string } }>(text).error
        ?.message;
    } catch {
      // Not Gauge's JSON error; try the other stream, then fall back.
    }
  }
  const detail =
    message ?? (result.stderr.trim() || result.stdout.trim()).slice(0, 300);
  return `Hosted Gauge needs a Gauge account. ${detail}`.trim();
};

/** Whether `root` or a parent directory is already a Gauge workspace. */
export const hasGaugeWorkspace = (root: string) => {
  let directory = path.resolve(root);
  for (;;) {
    if (
      existsSync(path.join(directory, "gauge.json")) ||
      existsSync(path.join(directory, ".gauge", "config.json"))
    ) {
      return true;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return false;
    }
    directory = parent;
  }
};
