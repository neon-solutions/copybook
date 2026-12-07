import { Option } from "commander";
import type { Command } from "commander";

import { COMMAND_REGISTRY } from "./commands/registry";
import { baseProgram } from "./program-base";

/** The command `args` runs: the first word that isn't a flag, or the one after `help`. */
export const invokedCommand = (args: readonly string[]) => {
  const words = args.filter((arg) => !arg.startsWith("-"));
  return words[0] === "help" ? words[1] : words[0];
};

/**
 * The program for one run. The command it runs is loaded and registered
 * for real; every other command gets a stand-in with the same name,
 * arguments, and description, so `--help` and typo suggestions still list
 * it. `commands` lists every flag, so it loads them all.
 */
export const createProgramFor = async (
  args: readonly string[],
  options: { json?: boolean } = {}
): Promise<Command> => {
  const invoked = invokedCommand(args);
  const loadAll = invoked === "commands";
  const program = baseProgram(options);
  const registers = await Promise.all(
    COMMAND_REGISTRY.map((entry) =>
      loadAll || entry.name === invoked ? entry.load() : undefined
    )
  );
  for (const [index, entry] of COMMAND_REGISTRY.entries()) {
    const register = registers[index];
    if (register) {
      register(program);
    } else {
      const stub = program.command(entry.name).description(entry.description);
      for (const arg of entry.args ?? []) {
        stub.argument(arg);
      }
      // Help shows "[options]" for commands with flags, as every command has.
      stub.addOption(new Option("--json").hideHelp());
    }
  }
  return program;
};
