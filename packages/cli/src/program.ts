import type { Command } from "commander";

import { registerCheck } from "./commands/check";
import { registerCommands } from "./commands/commands";
import { registerEval } from "./commands/eval";
import { registerInit } from "./commands/init";
import { registerList } from "./commands/list";
import { registerMcp } from "./commands/mcp";
import { registerReport } from "./commands/report";
import { registerShow } from "./commands/show";
import { registerSnapshot } from "./commands/snapshot";
import { registerStatus } from "./commands/status";
import { registerStudio } from "./commands/studio";
import { registerTest } from "./commands/test";
import { registerUsages } from "./commands/usages";
import { baseProgram } from "./program-base";

/**
 * The CLI with every command registered, for the catalog and tests.
 * `runCli` uses `createProgramFor`, which loads only the command it runs.
 */
export const createProgram = (options: { json?: boolean } = {}): Command => {
  const program = baseProgram(options);
  registerInit(program);
  registerStatus(program);
  registerList(program);
  registerShow(program);
  registerSnapshot(program);
  registerCheck(program);
  registerTest(program);
  registerEval(program);
  registerUsages(program);
  registerReport(program);
  registerStudio(program);
  registerMcp(program);
  registerCommands(program);

  return program;
};
