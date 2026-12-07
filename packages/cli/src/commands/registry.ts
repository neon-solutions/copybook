import type { Command } from "commander";

type Register = (program: Command) => unknown;

/**
 * Every command, in help order, with what `--help` shows and a loader for
 * its module. `runCli` loads only the command it runs, so `--version`,
 * `--help`, and light commands skip esbuild, oxc, and the rest. A test
 * checks these names, descriptions, and arguments against the commands.
 */
export const COMMAND_REGISTRY: readonly {
  args?: readonly string[];
  description: string;
  load: () => Promise<Register>;
  name: string;
}[] = [
  {
    description:
      "Set up Copybook: write copybook.config.ts, install the packages, and set up coding agents. Safe to run again.",
    load: () => import("./init").then((module) => module.registerInit),
    name: "init",
  },
  {
    description:
      "Show the project's definitions, snapshots, issues, and latest results, and what to do next.",
    load: () => import("./status").then((module) => module.registerStatus),
    name: "status",
  },
  {
    description: "List every definition, with its kind and placements.",
    load: () => import("./list").then((module) => module.registerList),
    name: "list",
  },
  {
    args: ["<id>"],
    description:
      "Show one definition: where it's shown, its params, its rendered output, tests, and history.",
    load: () => import("./show").then((module) => module.registerShow),
    name: "show",
  },
  {
    description: "Write a rendered snapshot of every definition.",
    load: () => import("./snapshot").then((module) => module.registerSnapshot),
    name: "snapshot",
  },
  {
    description:
      "Validate definitions and fail if any snapshot is missing, stale, or orphaned.",
    load: () => import("./check").then((module) => module.registerCheck),
    name: "check",
  },
  {
    description: "Check that commands and snippets parse, typecheck, and run.",
    load: () => import("./test").then((module) => module.registerTest),
    name: "test",
  },
  {
    description: "Give prompts to coding agents and check what they did.",
    load: () => import("./eval").then((module) => module.registerEval),
    name: "eval",
  },
  {
    description: "Show which product files import each definition.",
    load: () => import("./usages").then((module) => module.registerUsages),
    name: "usages",
  },
  {
    description:
      "Print a Markdown summary of changed definitions, for pull request comments.",
    load: () => import("./report").then((module) => module.registerReport),
    name: "report",
  },
  {
    description: "Browse, preview, and trace every definition in a local UI.",
    load: () => import("./studio").then((module) => module.registerStudio),
    name: "studio",
  },
  {
    description:
      "Serve this project to coding agents over MCP, on stdio. Your agent's MCP client starts it.",
    load: () => import("./mcp").then((module) => module.registerMcp),
    name: "mcp",
  },
  {
    description:
      "List every command, with its flags and whether agents can run it without asking.",
    load: () => import("./commands").then((module) => module.registerCommands),
    name: "commands",
  },
];
