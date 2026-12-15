// Data dir contract (plan 5.3) shared by every command's help/contract text,
// so `backup`, `restore`, `migrate`, `trust` and `install-service` all quote
// the same paths instead of drifting apart.

/** The data dir layout every install ends up with, in the order plan 5.3 lists it. */
export const DATA_DIR_LAYOUT = [
  "lkup.db",
  "blobs/",
  "config.json",
  "instance.key",
  "ca.crt",
  "ca.key",
  "server.crt",
  "server.key",
  "backups/snapshots/",
  "backups/journal/",
  "backups/blobs/",
  "models/",
  "logs/",
] as const;

export function renderDataDirLayout(dataDir: string): string {
  return [`${dataDir}/`, ...DATA_DIR_LAYOUT.map((entry) => `  ${entry}`)].join("\n");
}

/** The platform default from the installer contracts (installers/{windows,linux,macos}). */
export function defaultPlatformDataDir(platform: string): string {
  if (platform === "win32") return "%ProgramData%\\LineKeeper Up";
  if (platform === "darwin") return "/Library/Application Support/LineKeeper Up";
  return "/var/lib/lkup";
}

export interface DataDirIo {
  env: Record<string, string | undefined>;
  platform?: string;
}

/**
 * The running server's data dir, for building example paths in help text
 * (e.g. `${resolveDataDirForHelp(io)}/lkup.db`). Callers that need the
 * unset-case fallback rule explained in full should use
 * `describeDataDirResolution` instead — this one stays path-shaped so it is
 * safe to concatenate.
 */
export function resolveDataDirForHelp(io: DataDirIo): string {
  return io.env.LKUP_DATA_DIR ?? "<data dir>";
}

/** The full LKUP_DATA_DIR resolution rule (plan 5.3 / track A contract), as a sentence. */
export function describeDataDirResolution(io: DataDirIo): string {
  const explicit = io.env.LKUP_DATA_DIR;
  if (explicit) return explicit;
  const platform = io.platform ?? process.platform;
  return `./data (next to the working directory, when writable) or ${defaultPlatformDataDir(platform)} otherwise`;
}
