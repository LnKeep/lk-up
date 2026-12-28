// Cross-compiles the server with `bun build --compile` (plan 5.3): five targets, minified, no sourcemap,
// VERSION injected, web build embedded. Usage: `bun scripts/build.ts [--target <name>]...`
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { restoreStub, SERVER_DIR, WEB_DIST, writeEmbeddedModule } from "./embed-web.ts";

export const TARGETS = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-windows-x64",
  "bun-darwin-arm64",
  "bun-darwin-x64",
] as const;
export type Target = (typeof TARGETS)[number];

const REPO_ROOT = resolve(SERVER_DIR, "..", "..");
const DIST_DIR = join(SERVER_DIR, "dist");
const ENTRY = join(SERVER_DIR, "src", "index.ts");
const WINDOWS_ICON = join(REPO_ROOT, "installers", "windows", "lkup.ico");

export function outfileFor(target: Target): string {
  const ext = target.startsWith("bun-windows") ? ".exe" : "";
  return join(DIST_DIR, `lkup-server-${target}${ext}`);
}

// What `bun build --compile` is asked for. The Windows and Linux x64 servers are baseline builds: Bun's
// default x64 runtime needs AVX2 and exits with an illegal instruction on older processors (plant PCs and
// laptops that stayed on Windows 10, or got Linux instead), so the service would never start there. The
// file and artifact names keep the plain target name.
export function compileTargetFor(target: Target): string {
  return target === "bun-windows-x64" || target === "bun-linux-x64" ? `${target}-baseline` : target;
}

function parseTargets(argv: readonly string[]): Target[] {
  const picked: Target[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    let value: string | undefined;
    if (arg === "--target") {
      value = argv[++i];
    } else if (arg.startsWith("--target=")) {
      value = arg.slice("--target=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(`usage: bun scripts/build.ts [--target <${TARGETS.join("|")}>]...`);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
    if (value === undefined || !isTarget(value)) {
      throw new Error(`--target must be one of ${TARGETS.join(", ")}, got "${value ?? ""}"`);
    }
    picked.push(value);
  }
  return picked.length === 0 ? [...TARGETS] : picked;
}

function isTarget(value: string): value is Target {
  return (TARGETS as readonly string[]).includes(value);
}

async function run(cmd: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`${cmd.slice(0, 2).join(" ")} exited with code ${code}`);
  }
}

/**
 * Bun rewrites its own signed executable to produce the binary, which leaves an invalid code signature.
 * Apple Silicon kills unsigned arm64 binaries, so re-sign ad hoc whenever `codesign` is available
 * (developer Macs, macOS CI). Cross-compiled on Linux, the smoke script does the same before running.
 */
async function codesignAdHoc(file: string): Promise<boolean> {
  if (process.platform !== "darwin" || Bun.which("codesign") === null) {
    return false;
  }
  await Bun.spawn(["codesign", "--remove-signature", file], { stdout: "ignore", stderr: "ignore" })
    .exited;
  await run(["codesign", "--sign", "-", "--force", file], SERVER_DIR);
  return true;
}

async function main(): Promise<void> {
  const targets = parseTargets(process.argv.slice(2));
  const version = readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim();
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`VERSION file has an invalid version: "${version}"`);
  }
  mkdirSync(DIST_DIR, { recursive: true });

  const embedded = writeEmbeddedModule();
  if (embedded === 0) {
    console.warn(`warning: no web build at ${WEB_DIST}; binaries will serve the built-in page`);
  } else {
    console.log(`embedding ${embedded} web files from ${WEB_DIST}`);
  }

  try {
    for (const target of targets) {
      const outfile = outfileFor(target);
      const compileTarget = compileTargetFor(target);
      console.log(`\n== ${target} (${compileTarget}) -> ${outfile}`);
      await run(
        [
          process.execPath,
          "build",
          "--compile",
          `--target=${compileTarget}`,
          // No --sourcemap flag: with --compile, Bun 1.3 writes an external .map for any value, even
          // "none"; the compile default is no sourcemap at all.
          "--minify",
          // The Windows executable carries the LineKeeper Up icon (Explorer, taskbar) — but Bun accepts
          // --windows-icon only when it compiles on Windows; cross-compiled from Linux or macOS (the tag
          // pipeline) the executable has no icon of its own and the installer keeps its SetupIconFile.
          ...(target === "bun-windows-x64" && process.platform === "win32"
            ? [`--windows-icon=${WINDOWS_ICON}`]
            : []),
          "--define",
          `LKUP_VERSION=${JSON.stringify(version)}`,
          "--external",
          "better-sqlite3",
          "--outfile",
          outfile,
          ENTRY,
        ],
        SERVER_DIR,
      );
      if (!existsSync(outfile)) {
        throw new Error(`expected ${outfile} after build`);
      }
      if (target.startsWith("bun-darwin") && (await codesignAdHoc(outfile))) {
        console.log("ad-hoc code signature applied");
      }
      const mb = (statSync(outfile).size / 1_048_576).toFixed(1);
      console.log(`${target}: ${mb} MB`);
    }
  } finally {
    restoreStub();
  }
  console.log(`\nbuilt ${targets.length} target(s) for v${version}`);
}

main().catch((err: unknown) => {
  console.error(`build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
