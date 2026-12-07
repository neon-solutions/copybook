import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { VERSION } from "./meta";
import type { ModuleUse } from "./module-uses";

/** Where parsed imports are kept between runs. `.copybook/` is gitignored. */
export const USAGE_CACHE = ".copybook/cache/usages.json";

interface CacheFile {
  files: Record<string, { hash: string; uses: ModuleUse[] }>;
  /** The CLI version that wrote it. A new version, which can bring a new parser, starts over. */
  version: string;
}

export const hashSource = (source: string) =>
  createHash("sha1").update(source).digest("base64url");

/**
 * Each product file's imports, keyed by its path and a hash of its
 * content, so a run only parses the files that changed.
 */
export const openUsageCache = async (root: string) => {
  const file = path.join(root, USAGE_CACHE);
  let entries: CacheFile["files"] = {};
  try {
    const cached = JSON.parse(await readFile(file, "utf-8")) as CacheFile;
    if (cached.version === VERSION) {
      entries = cached.files;
    }
  } catch {
    // No cache yet, or an unreadable one: parse everything.
  }
  const next: CacheFile["files"] = {};
  let changed = false;
  return {
    get: (relative: string, hash: string) => {
      const entry = entries[relative];
      if (entry?.hash !== hash) {
        return;
      }
      next[relative] = entry;
      return entry.uses;
    },
    /** Writes the cache when a file was parsed, or one was deleted. */
    save: async () => {
      const removed = Object.keys(entries).some((key) => !(key in next));
      if (!(changed || removed)) {
        return;
      }
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        JSON.stringify({ files: next, version: VERSION } satisfies CacheFile)
      ).catch(() => {
        // A read-only checkout still works; it just parses every run.
      });
    },
    set: (relative: string, hash: string, uses: ModuleUse[]) => {
      next[relative] = { hash, uses };
      changed = true;
    },
  };
};
