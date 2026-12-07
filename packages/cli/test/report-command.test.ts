import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { runCli } from "../src/run";

const PACKAGES = path.resolve(import.meta.dirname, "../..");

const definitions = (suffix: string) =>
  `import { defineCommand } from "@copybook/core";
export const one = defineCommand({ id: "report.one", template: () => "echo one${suffix}" });
export const two = defineCommand({ id: "report.two", template: () => "echo two${suffix}" });
`;

const run = async (args: string[], cwd: string) => {
  const output = { stderr: "", stdout: "" };
  const code = await runCli(args, {
    cwd,
    env: {},
    stderr: { write: (text: string) => (output.stderr += text) },
    stdout: { write: (text: string) => (output.stdout += text) },
  });
  return { code, ...output };
};

describe("copybook report", () => {
  const roots: string[] = [];

  afterAll(async () => {
    await Promise.all(
      roots.map((root) => rm(root, { force: true, recursive: true }))
    );
  });

  it("shows each changed definition's own snapshot diff", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "copybook-report-"));
    roots.push(root);
    const modules = path.join(root, "node_modules", "@copybook");
    await mkdir(modules, { recursive: true });
    await symlink(path.join(PACKAGES, "core"), path.join(modules, "core"));
    await mkdir(path.join(root, "src"));
    await writeFile(
      path.join(root, "copybook.config.ts"),
      `export default { content: ["src/**/*.ts"] };\n`
    );
    await writeFile(path.join(root, "src", "defs.ts"), definitions(""));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q");
    // Common git settings that change diff headers must not hide the diffs.
    git("config", "diff.mnemonicPrefix", "true");
    git("config", "diff.noprefix", "true");
    const base = await run(["snapshot"], root);
    expect(base.code).toBe(0);
    git("add", "-A");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "base"
    );

    await writeFile(path.join(root, "src", "defs.ts"), definitions(" again"));
    const changed = await run(["snapshot"], root);
    expect(changed.code).toBe(0);
    const { stdout } = await run(["report", "--base", "HEAD"], root);

    const section = (id: string) => {
      const start = stdout.indexOf(`<summary><code>${id}</code></summary>`);
      return stdout.slice(start, stdout.indexOf("</details>", start));
    };
    expect(section("report.one")).toContain("+echo one again");
    expect(section("report.one")).not.toContain("two again");
    expect(section("report.two")).toContain("+echo two again");
  });
});
