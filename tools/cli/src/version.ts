import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Replaced with a value baked in at build time by the release pipeline
// (`bun build --compile`, track A) once that wiring exists. Until then this
// only matters when no VERSION file is reachable from the running module or
// the working directory (e.g. a compiled binary run outside the repo).
const EMBEDDED_VERSION = "0.0.0-dev";

function findVersionFile(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, "VERSION");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/**
 * The repo-root VERSION file's content, searched for from this module's own
 * location first (works for `bun tools/cli/src/bin.ts` and for `bun run` from
 * anywhere in the monorepo) and then from `cwd` (covers unusual layouts).
 * Falls back to the embedded constant so the command never throws.
 */
export function resolveVersion(cwd: string): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  for (const start of [moduleDir, cwd]) {
    const file = findVersionFile(start);
    if (!file) continue;
    try {
      const content = readFileSync(file, "utf8").trim();
      if (content) return content;
    } catch {
      // try the next candidate directory
    }
  }
  return EMBEDDED_VERSION;
}
