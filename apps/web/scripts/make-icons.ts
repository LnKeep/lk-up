// Rasterises public/icons/icon.svg to the 192 and 512 px PNGs the manifest lists.
// Uses macOS QuickLook (`qlmanage`) — no npm dependency; run on the Mac that edits the icon:
//   bun run icons
// The PNGs are committed, so other platforms do not need this script.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const svg = resolve(import.meta.dirname, "../public/icons/icon.svg");
const outDir = resolve(import.meta.dirname, "../public/icons");

function rasterise(size: number): void {
  const tmp = mkdtempSync(join(tmpdir(), "lkup-icon-"));
  const result = spawnSync("qlmanage", ["-t", "-s", String(size), "-o", tmp, svg], {
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`qlmanage exited with ${result.status}: ${result.stderr}`);
  }
  const produced = join(tmp, "icon.svg.png");
  if (!existsSync(produced)) throw new Error(`qlmanage produced no file for ${size}px`);
  renameSync(produced, join(outDir, `icon-${size}.png`));
  rmSync(tmp, { recursive: true, force: true });
  console.log(`icon-${size}.png`);
}

rasterise(192);
rasterise(512);
