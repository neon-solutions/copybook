import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { loadProject } from "../src/load";
import { findUsages } from "../src/usages";
import { openWorkspace } from "../src/workspace";
import type { Workspace } from "../src/workspace";

const PACKAGES = path.resolve(import.meta.dirname, "../..");

const command = (name: string, id: string) =>
  `import { defineCommand } from "@copybook/core";\nexport const ${name} = defineCommand({ id: "${id}", template: () => "echo ${id}" });\n`;

/** A small project in a temp dir, linking this checkout's packages. */
const project = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "copybook-cache-"));
  const modules = path.join(root, "node_modules", "@copybook");
  await mkdir(modules, { recursive: true });
  await symlink(path.join(PACKAGES, "core"), path.join(modules, "core"));
  await symlink(path.join(PACKAGES, "cli"), path.join(modules, "cli"));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "app"));
  await writeFile(
    path.join(root, "copybook.config.ts"),
    `export default { content: ["src/**/*.ts"], usage: { include: ["app/**/*.tsx"] } };\n`
  );
  await writeFile(path.join(root, "src", "a.ts"), command("a", "cache.a"));
  await writeFile(
    path.join(root, "app", "page.tsx"),
    `import { a } from "../src/a";\nexport const Page = () => a.id;\n`
  );
  return root;
};

const ids = async (root: string) => {
  const loaded = await loadProject(root);
  return loaded.definitions.map(({ definition }) => definition.id);
};

const usagesOf = async (root: string) => {
  const report = await findUsages(await loadProject(root));
  return report?.usages;
};

/** mtime has millisecond precision; make sure an edit lands on a new one. */
const tick = () => sleep(20);

describe("caches", () => {
  const roots: string[] = [];
  let workspace: Workspace | undefined;

  const fresh = async () => {
    const root = await project();
    roots.push(root);
    return root;
  };

  afterEach(async () => {
    workspace?.close();
    workspace = undefined;
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
    );
  });

  it("serves an unchanged project from the bundle cache, and reloads edits", async () => {
    const root = await fresh();
    await expect(ids(root)).resolves.toStrictEqual(["cache.a"]);
    await expect(ids(root)).resolves.toStrictEqual(["cache.a"]);

    await tick();
    await writeFile(path.join(root, "src", "a.ts"), command("a", "cache.a2"));
    await expect(ids(root)).resolves.toStrictEqual(["cache.a2"]);

    await writeFile(path.join(root, "src", "b.ts"), command("b", "cache.b"));
    await expect(ids(root)).resolves.toStrictEqual(["cache.a2", "cache.b"]);
  });

  it("rebuilds when the tsconfig changes", async () => {
    const root = await fresh();
    await writeFile(path.join(root, "src", "b.ts"), command("b", "cache.b"));
    await writeFile(
      path.join(root, "src", "a.ts"),
      `import { b } from "@lib/b";\nexport const a = b;\n`
    );
    // A path alias only resolves once the tsconfig declares it.
    await expect(ids(root)).rejects.toThrow("@lib/b");

    await writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": ["./src/*"] } } })
    );
    await expect(ids(root)).resolves.toStrictEqual(["cache.b"]);
  });

  it("re-scans a product file when it changes", async () => {
    const root = await fresh();
    await writeFile(path.join(root, "src", "b.ts"), command("b", "cache.b"));
    await expect(usagesOf(root)).resolves.toStrictEqual({
      "cache.a": ["app/page.tsx"],
    });
    await expect(usagesOf(root)).resolves.toStrictEqual({
      "cache.a": ["app/page.tsx"],
    });

    await writeFile(
      path.join(root, "app", "page.tsx"),
      `import { b } from "../src/b";\nexport const Page = () => b.id;\n`
    );
    await expect(usagesOf(root)).resolves.toStrictEqual({
      "cache.b": ["app/page.tsx"],
    });
  });

  it("reloads once after writing snapshots, not again for its own writes", async () => {
    const root = await fresh();
    let loads = 0;
    workspace = await openWorkspace({
      cwd: root,
      load: () => {
        loads += 1;
        return loadProject(root);
      },
    });
    workspace.watch();
    await workspace.writeSnapshots();
    await sleep(600);
    await workspace.current();

    // The first load, then the reload after the write.
    expect(loads).toBe(2);
  });
});
