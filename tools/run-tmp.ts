// A test run's own temp directory (2026-10-04: test leftovers, ~25 GB of them, filled the disk).
//
// Three things left directories in the per-user temp dir, several GB an hour while tracks ran:
// - vitest copies every transformed module to `<tmp>/<21 random characters>/ssr|client` for its
//   forks and removes the directory only when a run closes in order: Ctrl-C and SIGTERM skip that,
//   and 5.0.1 never removes the one of a run started inside a package (`Vitest._tmpDir`);
// - `e2e/playwright.config.ts` made six `lkup-e2e-*` data directories on every load, in the runner
//   and again in each worker, and removed none;
// - tests that are killed never reach their own `rmSync`.
//
// So a run now has one directory, `<tmp>/lkup-runs/<pid>-<random>`, with `TMPDIR` pointing at it:
// everything the run and its children write to "the temp dir" lands there and goes with it.
// The shell half (the gate's directory and the sweep of what killed runs left) is tools/run-tmp.sh.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** The folder of the run directories inside the real temp dir; tools/run-tmp.sh sweeps it. */
const RUNS_DIR = "lkup-runs";

// Every vitest config is bundled on its own, so each has a copy of this module: what the process
// has to remove on exit is kept on `globalThis`, with one `exit` listener for all of them.
const REGISTRY = Symbol.for("lkup.run-tmp");
type Registry = { [REGISTRY]?: Set<string> };

function removeOnExit(dir: string): void {
  const holder = globalThis as Registry;
  let dirs = holder[REGISTRY];
  if (dirs === undefined) {
    const made = new Set<string>();
    dirs = made;
    holder[REGISTRY] = made;
    process.on("exit", () => {
      for (const each of made) {
        try {
          rmSync(each, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // A child still writing there: the sweep takes what is left. Never change the exit code.
        }
      }
    });
  }
  dirs.add(dir);
}

/**
 * Gives this run its temp directory and points `TMPDIR` at it; returns the directory. The process
 * that made it removes it when it exits — a pass, a failure, Ctrl-C or SIGTERM alike. A run killed
 * outright leaves it behind, and the sweep removes it once that pid is gone.
 *
 * A process started inside a run (the gate's vitest, a Playwright worker) inherits `LKUP_RUN_TMP`
 * and uses that directory; only its maker removes it.
 */
export function useRunTmp(): string {
  const inherited = process.env.LKUP_RUN_TMP;
  if (inherited !== undefined && existsSync(inherited)) return inherited;
  const base = tmpdir();
  const runs = join(base, RUNS_DIR);
  mkdirSync(runs, { recursive: true });
  const dir = mkdtempSync(join(runs, `${process.pid}-`));
  process.env.LKUP_TMP_BASE = base;
  process.env.LKUP_RUN_TMP = dir;
  process.env.TMPDIR = dir;
  removeOnExit(dir);
  return dir;
}

/**
 * The same for vitest, as a plugin every vitest config of the repository lists (the root one and
 * each package's, so a run started inside a package is covered too). The directory is made when
 * the config is read: before vitest creates its projects and forks its workers.
 */
export function runTmp() {
  useRunTmp();
  return {
    name: "lkup:run-tmp",
    configureVitest({ vitest }: { vitest: object }): void {
      // The root project's module directory was named before any config was read, so it is still
      // in the real temp dir, and vitest 5.0.1 never removes it. Only a directory vitest named
      // (21 characters of nanoid) is touched.
      const dir = (vitest as { _tmpDir?: unknown })._tmpDir;
      if (typeof dir === "string" && /^[\w-]{21}$/.test(basename(dir))) removeOnExit(dir);
    },
  };
}
