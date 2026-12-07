import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Metafile, Plugin } from "esbuild";

import { CopybookError } from "./errors";
import { VERSION } from "./meta";

interface BundleOptions {
  /** The entry module's source. */
  contents: string;
  /** Names the output file in the cache. */
  name: string;
  root: string;
  stubs?: readonly string[];
  tsconfig?: string;
}

export const escapeRegExp = (value: string) =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

const stubPlugin = (stubs: readonly string[]): Plugin => ({
  name: "copybook-stubs",
  setup: (pluginBuild) => {
    if (stubs.length === 0) {
      return;
    }
    // esbuild runs filters in Go, which has no `u` flag.
    // oxlint-disable-next-line require-unicode-regexp
    const filter = new RegExp(`^(${stubs.map(escapeRegExp).join("|")})$`);
    pluginBuild.onResolve({ filter }, (args) => ({
      namespace: "copybook-stub",
      path: args.path,
    }));
    pluginBuild.onLoad(
      // oxlint-disable-next-line require-unicode-regexp -- esbuild filters are Go regexes
      { filter: /.*/, namespace: "copybook-stub" },
      () => ({
        contents: "export default {};",
        loader: "js",
      })
    );
  },
});

/** A file's identity for the cache: an edit changes its mtime or size. */
interface Stamp {
  mtimeMs: number;
  path: string;
  size: number;
}

/** The last build of one bundle, so an unchanged project skips esbuild. */
interface Manifest {
  /** Every input file, and each input's directory, which changes when a file is added there. */
  inputs: Stamp[];
  key: string;
  output: string;
}

const cacheDirOf = (root: string) =>
  path.join(root, "node_modules", ".cache", "copybook");

const stampOf = async (file: string): Promise<Stamp | undefined> => {
  try {
    const info = await stat(file);
    return { mtimeMs: info.mtimeMs, path: file, size: info.size };
  } catch {
    return undefined;
  }
};

/** The files esbuild read, and their directories, from its metafile. */
const stampInputs = async (metafile: Metafile, root: string) => {
  const files = Object.keys(metafile.inputs)
    .filter((input) => !input.includes(":") && input !== "<stdin>")
    .map((input) => path.resolve(root, input));
  const paths = [
    ...new Set([...files, ...files.map((file) => path.dirname(file))]),
  ];
  const stamps = await Promise.all(paths.map(stampOf));
  return stamps.filter((stamp): stamp is Stamp => stamp !== undefined);
};

/** The manifest, or null when there's none or it can't be read. */
const readManifest = async (file: string): Promise<Manifest | null> => {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as Manifest;
  } catch {
    return null;
  }
};

/** The cached bundle, when none of its inputs changed since it was built. */
const cachedBundle = async (manifestFile: string, key: string) => {
  const manifest = await readManifest(manifestFile);
  if (manifest?.key !== key || !existsSync(manifest.output)) {
    return;
  }
  const current = await Promise.all(
    manifest.inputs.map((input) => stampOf(input.path))
  );
  const unchanged = manifest.inputs.every(
    (input, index) =>
      current[index]?.mtimeMs === input.mtimeMs &&
      current[index]?.size === input.size
  );
  return unchanged ? manifest.output : undefined;
};

/** Writes `contents` so it only ever appears complete, as other processes may read it. */
const writeAtomic = async (file: string, contents: string | Uint8Array) => {
  const partial = `${file}.${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(partial, contents);
  await rename(partial, file);
};

/** Dependencies stay external and resolve from the project's node_modules. */
const bundleAndImportUnchecked = async ({
  contents,
  name,
  root,
  stubs = [],
  tsconfig,
}: BundleOptions): Promise<Record<string, unknown>> => {
  const tsconfigPath = path.resolve(root, tsconfig ?? "tsconfig.json");
  const hasTsconfig = existsSync(tsconfigPath);
  const cacheDir = cacheDirOf(root);
  const manifestFile = path.join(cacheDir, `${name}.manifest.json`);
  // What the build depends on besides its input files.
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        VERSION,
        contents,
        stubs,
        hasTsconfig ? tsconfigPath : null,
      ])
    )
    .digest("hex");
  const cached = await cachedBundle(manifestFile, key);
  if (cached) {
    return (await import(pathToFileURL(cached).href)) as Record<
      string,
      unknown
    >;
  }

  // esbuild starts a native service, so it loads only when a build is needed.
  const { build } = await import("esbuild");
  const result = await build({
    absWorkingDir: root,
    bundle: true,
    format: "esm",
    loader: { ".css": "empty", ".scss": "empty", ".svg": "empty" },
    logLevel: "silent",
    metafile: true,
    packages: "external",
    platform: "node",
    plugins: [stubPlugin(stubs)],
    sourcemap: "inline",
    stdin: {
      contents,
      loader: "ts",
      resolveDir: root,
      sourcefile: `${name}.ts`,
    },
    target: "node22",
    write: false,
    ...(hasTsconfig ? { tsconfig: tsconfigPath } : {}),
  });

  const [output] = result.outputFiles;
  if (!output) {
    throw new Error("esbuild produced no output.");
  }
  // The bundle lives inside the project so bare imports resolve from its
  // node_modules. The hash keeps Node's module cache from serving old code.
  const hash = createHash("sha256").update(output.contents).digest("hex");
  const file = path.join(cacheDir, `${name}-${hash.slice(0, 12)}.mjs`);
  await mkdir(cacheDir, { recursive: true });
  if (!existsSync(file)) {
    await writeAtomic(file, output.contents);
  }
  const inputs = [
    ...(await stampInputs(result.metafile, root)),
    ...(hasTsconfig ? [await stampOf(tsconfigPath)] : []),
  ].filter((stamp): stamp is Stamp => stamp !== undefined);
  await writeAtomic(
    manifestFile,
    JSON.stringify({ inputs, key, output: file } satisfies Manifest)
  ).catch(() => {
    // Without a manifest the next run just builds again.
  });
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
};

/**
 * Bundles TypeScript sources with esbuild, so tsconfig path aliases and
 * extensionless imports resolve, then imports the result. A syntax error or
 * a throw in the project's code becomes a LOAD_FAILED error.
 */
export const bundleAndImport = async (
  options: BundleOptions
): Promise<Record<string, unknown>> => {
  try {
    return await bundleAndImportUnchecked(options);
  } catch (error) {
    if (error instanceof CopybookError) {
      throw error;
    }
    throw new CopybookError(
      "LOAD_FAILED",
      `Couldn't load the ${options.name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};
