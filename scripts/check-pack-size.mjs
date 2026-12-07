#!/usr/bin/env node
/**
 * Fails when a published package's tarball grows past its budget, so a
 * stray sourcemap or a duplicated bundle can't sneak back into npm.
 * Run after `pnpm build:packages`.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Packed (gzipped) bytes, about 25% above the current size. */
const BUDGETS = {
  "packages/cli": 270_000,
  "packages/core": 25_000,
};

let failed = false;
for (const [dir, budget] of Object.entries(BUDGETS)) {
  const [pack] = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: path.join(ROOT, dir),
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  const maps = pack.files.filter((file) => file.path.endsWith(".map"));
  const over = pack.size > budget;
  failed ||= over || maps.length > 0;
  console.log(
    `${over || maps.length > 0 ? "✗" : "✓"} ${pack.name}: ${(pack.size / 1000).toFixed(1)} kB packed, ${(pack.unpackedSize / 1000).toFixed(1)} kB unpacked, ${pack.entryCount} files (budget ${budget / 1000} kB)`
  );
  if (maps.length > 0) {
    console.log(`  ${maps.length} sourcemaps would ship: ${maps[0].path}`);
  }
}
process.exit(failed ? 1 : 0);
