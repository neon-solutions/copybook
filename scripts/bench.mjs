#!/usr/bin/env node
/**
 * Times the Copybook CLI on a large synthetic project, so performance
 * changes come with numbers. Run `pnpm build:packages` first, then:
 *
 *   pnpm bench                      # every command, 5 runs each
 *   pnpm bench --runs 3 --only status,check
 *   pnpm bench --json > bench.json
 *   pnpm bench --budget             # fail when a command is over its budget
 *
 * The project has 500 TypeScript definitions (every tenth embeds another),
 * 200 Markdown prompts, 1,000 product files that render them, and 100
 * TypeScript snippets for the typecheck tier. It lives in a temp directory
 * and links @copybook/core and @copybook/cli from this checkout.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "packages/cli/dist/bin.js");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const SIZES = {
  definitions: Number(option("definitions", 500)),
  markdown: Number(option("markdown", 200)),
  snippets: Number(option("snippets", 100)),
  usages: Number(option("usages", 1000)),
};
const RUNS = Number(option("runs", 5));
const ONLY = option("only", "")?.split(",").filter(Boolean);

/**
 * Warm medians the CLI must stay under on the synthetic project, with
 * headroom for slower CI machines. `--budget` enforces them.
 */
const BUDGETS_MS = {
  "--version": 150,
  check: 2500,
  status: 1500,
};

const write = (file, content) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const pad = (n) => String(n).padStart(4, "0");

const createProject = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "copybook-bench-"));
  const modules = path.join(dir, "node_modules", "@copybook");
  mkdirSync(modules, { recursive: true });
  symlinkSync(path.join(ROOT, "packages/core"), path.join(modules, "core"));
  symlinkSync(path.join(ROOT, "packages/cli"), path.join(modules, "cli"));
  write(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "copybook-bench", private: true, type: "module" })
  );
  write(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        module: "esnext",
        moduleResolution: "bundler",
        strict: true,
        target: "es2022",
      },
    })
  );
  write(
    path.join(dir, "copybook.config.ts"),
    `import { defineConfig } from "@copybook/cli";

export default defineConfig({
  content: ["src/**/*.ts"],
  markdown: [{ dir: "prompts", idPrefix: "bench.prompts" }],
  usage: { include: ["app/**/*.tsx"] },
});
`
  );

  const perFile = 25;
  for (let file = 0; file < SIZES.definitions / perFile; file += 1) {
    const lines = [
      'import { defineCommand, definePrompt, defineSnippet, p } from "@copybook/core";',
      "",
    ];
    for (let n = 0; n < perFile; n += 1) {
      const i = file * perFile + n;
      if (i % 10 === 9) {
        lines.push(
          `import { def${pad(i - 1)} as embedded${pad(i)} } from "./defs-${pad(Math.floor((i - 1) / perFile))}";`
        );
      }
    }
    lines.push("");
    for (let n = 0; n < perFile; n += 1) {
      const i = file * perFile + n;
      const id = `bench.area${i % 12}.def-${pad(i)}`;
      if (i % 10 === 9) {
        lines.push(
          `export const def${pad(i)} = definePrompt({ id: "${id}", params: { projectId: p.string().example("proj-${i}") }, placements: ["area${i % 12}/page-${i % 40}"], template: (t, { projectId }) => t\`
  Set up project \${projectId}.
  1. \${t.cmd(embedded${pad(i)}, { projectId })}
  2. Check the dashboard.
\`, title: "Prompt ${i}" });`
        );
      } else if (i % 3 === 0) {
        lines.push(
          `export const def${pad(i)} = defineSnippet({ id: "${id}", lang: "bash", params: { projectId: p.string().example("proj-${i}") }, placements: ["area${i % 12}/page-${i % 40}"], template: (t, { projectId }) => t\`curl -s https://api.example.com/projects/\${projectId}/items/${i}\`, verify: "syntax" });`
        );
      } else {
        lines.push(
          `export const def${pad(i)} = defineCommand({ id: "${id}", params: { projectId: p.string().example("proj-${i}") }, placements: ["area${i % 12}/page-${i % 40}"], template: (t, { projectId }) => t\`acme deploy --project \${projectId} --step ${i}\`, verify: "syntax" });`
        );
      }
    }
    write(
      path.join(dir, "src", `defs-${pad(file)}.ts`),
      `${lines.join("\n")}\n`
    );
  }

  const snippetLines = ['import { defineSnippet } from "@copybook/core";', ""];
  for (let i = 0; i < SIZES.snippets; i += 1) {
    snippetLines.push(
      `export const snippet${pad(i)} = defineSnippet({ id: "bench.snippets.ts-${pad(i)}", lang: "ts", template: (t) => t\`
  const values${i}: number[] = [1, 2, 3].map((n) => n * ${i});
  export const total${i} = values${i}.reduce((a, b) => a + b, 0);
\`, verify: "typecheck" });`
    );
  }
  write(path.join(dir, "src", "snippets.ts"), `${snippetLines.join("\n")}\n`);

  for (let i = 0; i < SIZES.markdown; i += 1) {
    write(
      path.join(dir, "prompts", `prompt-${pad(i)}.md`),
      `---\ntitle: Markdown prompt ${i}\nplacements:\n  - docs/page-${i % 30}\n---\n\nSet up the project for step ${i}.\n\n1. Install the CLI.\n2. Run \`acme init --step ${i}\`.\n3. Deploy.\n`
    );
  }

  for (let i = 0; i < SIZES.usages; i += 1) {
    const def = (i * 7) % SIZES.definitions;
    const file = Math.floor(def / perFile);
    write(
      path.join(dir, "app", `area${i % 12}`, `page-${pad(i)}.tsx`),
      `import { render, toText } from "@copybook/core";\n\nimport { def${pad(def)} } from "../../src/defs-${pad(file)}";\n\nexport const Page${i} = ({ projectId }: { projectId: string }) => (\n  <pre>{toText(render(def${pad(def)}, { projectId }))}</pre>\n);\n`
    );
  }

  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=bench",
      "-c",
      "user.email=bench@example.com",
      "commit",
      "-qm",
      "bench",
    ],
    { cwd: dir }
  );
  // Snapshots exist, so status and check compare instead of reporting everything missing.
  spawnSync(process.execPath, [BIN, "snapshot"], {
    cwd: dir,
    encoding: "utf-8",
  });
  return dir;
};

const CACHE_DIRS = ["node_modules/.cache/copybook", ".copybook/cache"];

const COMMANDS = [
  { args: ["--version"], name: "--version" },
  { args: ["--help"], name: "--help" },
  { args: ["status", "--json"], name: "status" },
  { args: ["check"], name: "check" },
  { args: ["list"], name: "list" },
  { args: ["usages"], name: "usages" },
  { args: ["snapshot"], name: "snapshot" },
  {
    args: [
      "test",
      "--tier",
      "typecheck",
      "--only",
      ...Array.from(
        { length: SIZES.snippets },
        (_, i) => `bench.snippets.ts-${pad(i)}`
      ),
    ],
    name: "test --tier typecheck",
  },
];

const time = (dir, commandArgs) => {
  const started = performance.now();
  const result = spawnSync(process.execPath, [BIN, ...commandArgs], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...process.env, CI: "" },
  });
  const ms = performance.now() - started;
  if (result.status === 2) {
    throw new Error(
      `copybook ${commandArgs.slice(0, 3).join(" ")} couldn't run:\n${result.stderr || result.stdout}`
    );
  }
  return ms;
};

const median = (values) => {
  const sorted = [...values].toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const p95 = (values) => {
  const sorted = [...values].toSorted((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  ];
};

if (!existsSync(BIN)) {
  console.error("Build the packages first: pnpm build:packages");
  process.exit(2);
}

const dir = createProject();
const results = [];
try {
  for (const command of COMMANDS) {
    if (ONLY?.length && !ONLY.includes(command.name)) {
      continue;
    }
    for (const cache of CACHE_DIRS) {
      rmSync(path.join(dir, cache), { force: true, recursive: true });
    }
    const cold = time(dir, command.args);
    const runs = command.name.startsWith("test") ? Math.min(RUNS, 2) : RUNS;
    const warm = Array.from({ length: runs }, () => time(dir, command.args));
    results.push({
      cold: Math.round(cold),
      name: command.name,
      p95: Math.round(p95(warm)),
      warm: Math.round(median(warm)),
    });
    if (!flag("json")) {
      const last = results.at(-1);
      console.log(
        `${last.name.padEnd(24)} cold ${String(last.cold).padStart(6)} ms   warm ${String(last.warm).padStart(6)} ms   p95 ${String(last.p95).padStart(6)} ms`
      );
    }
  }
} finally {
  if (flag("keep")) {
    console.error(`Kept the project at ${dir}`);
  } else {
    rmSync(dir, { force: true, recursive: true });
  }
}

if (flag("json")) {
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        results,
        sizes: SIZES,
      },
      null,
      2
    )
  );
}

if (flag("budget")) {
  const over = results.filter(
    (result) =>
      BUDGETS_MS[result.name] !== undefined &&
      result.warm > BUDGETS_MS[result.name]
  );
  for (const result of over) {
    console.error(
      `over budget: ${result.name} took ${result.warm} ms warm, budget ${BUDGETS_MS[result.name]} ms`
    );
  }
  process.exit(over.length > 0 ? 1 : 0);
}
