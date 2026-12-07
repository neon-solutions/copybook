import { describe, expect, it } from "vitest";

import { COMMAND_REGISTRY } from "../src/commands/registry";
import { createProgram } from "../src/program";
import { createProgramFor, invokedCommand } from "../src/program-lazy";

const argumentTerm = (argument: {
  name: () => string;
  required: boolean;
  variadic: boolean;
}) =>
  `${argument.required ? "<" : "["}${argument.name()}${argument.variadic ? "..." : ""}${argument.required ? ">" : "]"}`;

describe("command registry", () => {
  it("matches the real commands' names, order, descriptions, and arguments", () => {
    const real = createProgram().commands.map((command) => ({
      args: command.registeredArguments.map(argumentTerm),
      description: command.description(),
      name: command.name(),
    }));
    expect(
      COMMAND_REGISTRY.map(({ args = [], description, name }) => ({
        args: [...args],
        description,
        name,
      }))
    ).toStrictEqual(real);
  });

  it("prints the same top-level help as the full program", async () => {
    const lazy = await createProgramFor(["--help"]);
    expect(lazy.helpInformation()).toBe(createProgram().helpInformation());
  });

  it("finds the command an argument list runs", () => {
    expect(invokedCommand(["--json", "status"])).toBe("status");
    expect(invokedCommand(["help", "show"])).toBe("show");
    expect(invokedCommand(["--version"])).toBeUndefined();
  });
});
