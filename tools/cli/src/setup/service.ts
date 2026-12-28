// The systemd service `lkup` for step 1 of `lkup setup` (contracts §197): its state through
// `systemctl`, read without root, and a start, through `sudo` unless already root. Everything goes
// through `io.run`, so tests never touch a real service manager; on another OS there is no service
// line (the Mac app and the Windows service have their own assistants).

import type { CliIo, CommandRunner, RunResult } from "../io.ts";
import { defaultRunner } from "../run.ts";

export const SERVICE_NAME = "lkup";

export type ServiceState =
  | "active"
  | "activating"
  | "inactive"
  | "failed"
  | "not_installed"
  | "unknown";

/** `systemctl is-active` prints one word and exits non-zero for anything but active. */
export function stateFromIsActive(res: RunResult): ServiceState {
  if (res.error !== undefined) return "unknown";
  const word = res.stdout.trim().split(/\s+/)[0] ?? "";
  switch (word) {
    case "active":
      return "active";
    case "activating":
    case "reloading":
      return "activating";
    case "inactive":
      return "inactive";
    case "failed":
      return "failed";
    case "deactivating":
      return "inactive";
    default:
      return word === "" ? "unknown" : "unknown";
  }
}

export async function serviceState(io: CliIo, unit = SERVICE_NAME): Promise<ServiceState> {
  if ((io.platform ?? process.platform) !== "linux") return "unknown";
  const run: CommandRunner = io.run ?? defaultRunner;
  const loaded = await run("systemctl", ["show", "-p", "LoadState", "--value", unit]);
  if (loaded.error === undefined && loaded.code === 0 && loaded.stdout.trim() === "not-found") {
    return "not_installed";
  }
  return stateFromIsActive(await run("systemctl", ["is-active", unit]));
}

/** `systemctl start lkup`, through sudo unless root; the error text when it failed. */
export async function startService(io: CliIo, unit = SERVICE_NAME): Promise<string | null> {
  const run: CommandRunner = io.run ?? defaultRunner;
  const uid = io.uid ?? process.getuid?.();
  const res =
    uid === 0
      ? await run("systemctl", ["start", unit])
      : await run("sudo", ["systemctl", "start", unit]);
  if (res.error !== undefined) return res.error;
  if (res.code !== 0)
    return res.stderr.trim() || res.stdout.trim() || `exit code ${res.code ?? "?"}`;
  return null;
}

export function serviceLine(state: ServiceState, unit = SERVICE_NAME): string {
  switch (state) {
    case "active":
      return `Service "${unit}": running`;
    case "activating":
      return `Service "${unit}": starting…`;
    case "inactive":
      return `Service "${unit}": stopped`;
    case "failed":
      return `Service "${unit}": failed (journalctl -u ${unit} -n 50 says why)`;
    case "not_installed":
      return `Service "${unit}": not installed (install the lkup-server package or run install.sh)`;
    case "unknown":
      return `Service "${unit}": state unknown`;
  }
}
