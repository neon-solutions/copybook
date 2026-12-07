import { cpSync, existsSync, readFileSync } from "node:fs";

import { defineConfig } from "tsup";

const { version } = JSON.parse(readFileSync("package.json", "utf-8")) as {
  version: string;
};

const STUDIO_DIST = "../studio/dist";

export default defineConfig({
  // `copybook` runs dist/bin.js. A hashbang is valid at the top of any ES
  // module, so it can go on every output.
  banner: { js: "#!/usr/bin/env node" },
  clean: true,
  define: { __COPYBOOK_VERSION__: JSON.stringify(version) },
  dts: { entry: "src/index.ts" },
  // One build for both entries, so they share chunks instead of each
  // bundling its own copy.
  entry: ["src/index.ts", "src/bin.ts"],
  // Smaller files that keep their function names, so stack traces in bug
  // reports stay readable.
  esbuildOptions: (options) => {
    options.minifyIdentifiers = false;
    options.minifySyntax = true;
    options.minifyWhitespace = true;
  },
  format: ["esm"],
  // Ship the prebuilt Studio UI next to the CLI bundle.
  onSuccess: () => {
    if (!existsSync(STUDIO_DIST)) {
      return Promise.reject(
        new Error("Build @copybook/studio first: its dist is missing.")
      );
    }
    cpSync(STUDIO_DIST, "dist/studio", { recursive: true });
    return Promise.resolve();
  },
  platform: "node",
  // Maps help local debugging; package.json leaves them out of the tarball.
  sourcemap: true,
  splitting: true,
  target: "node22",
});
