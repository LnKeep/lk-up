import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Injected at build time by scripts/build.ts via `bun build --define LKUP_VERSION='"x.y.z"'`.
// When running from source (`bun run`, vitest) the identifier is undeclared and the VERSION file is read.
declare const LKUP_VERSION: string | undefined;

export const UNKNOWN_VERSION = "0.0.0-unknown";
const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * Walks up from `startDir` looking for the repo-root `VERSION` file (the one next to a package.json).
 * Returns undefined when not found, e.g. inside a compiled binary.
 */
export function readVersionFile(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  let dir = startDir;
  for (let depth = 0; depth < 12; depth++) {
    const candidate = join(dir, "VERSION");
    if (existsSync(candidate) && existsSync(join(dir, "package.json"))) {
      const value = readFileSync(candidate, "utf8").trim();
      if (VERSION_PATTERN.test(value)) {
        return value;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return undefined;
}

/** Build-time define first, then the VERSION file, then a visible fallback. */
export function resolveVersion(): string {
  if (typeof LKUP_VERSION === "string" && VERSION_PATTERN.test(LKUP_VERSION)) {
    return LKUP_VERSION;
  }
  return readVersionFile() ?? UNKNOWN_VERSION;
}
