// The `keys` backup profile (plan 5.3, contracts §31): the server's identity — `instance.key`, the
// local CA (`ca.key`, `ca.crt`), `config.json` — and the rows of `server_secret`, in one file
// encrypted with a passphrase. With it a restored server is the same instance: phones keep
// trusting it (the CA is the same) and the receipts clients hold stay verifiable (plan 5.2).
//
// File: `LKUPKEYS1\n` + JSON `{ kdf: { name: "scrypt", N, r, p, salt }, cipher: { name:
// "aes-256-gcm", iv, tag }, data }` (base64 fields); the scrypt key of the passphrase (NFKC)
// decrypts `data` to the JSON of `KeysPayload`. `node:crypto` only, the same in Bun and on Node.

import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDriver } from "@lkup/schema";
import { writeFileAtomic } from "./files.ts";
import { isoStamp } from "./snapshots.ts";

export const KEYS_MAGIC = "LKUPKEYS1\n";
export const KEY_FILES = ["instance.key", "ca.key", "ca.crt", "config.json"] as const;
export type KeyFile = (typeof KEY_FILES)[number];
/** Contracts §31: a passphrase of at least 12 characters. */
export const MIN_PASSPHRASE = 12;
export const MAX_PASSPHRASE = 1024;
/** The `server_secret` row that records when the keys were last saved (unix ms). */
export const KEYS_SAVED_SECRET = "keys_saved_at";

const KDF = { name: "scrypt", N: 32768, r: 8, p: 1 } as const;

/** What the file decrypts to. */
export interface KeysPayload {
  instance_id: string;
  /** ISO 8601, UTC. */
  created_at: string;
  /** Base64 of each file of the data directory. */
  files: Record<KeyFile, string>;
  server_secrets: Array<{ name: string; value: string }>;
}

export type KeysErrorCode =
  | "bad_passphrase"
  | "invalid_keys_file"
  | "keys_missing"
  | "passphrase_too_short"
  | "passphrase_too_long";

export class KeysError extends Error {
  override name = "KeysError";
  constructor(
    readonly code: KeysErrorCode,
    message: string,
    readonly missing: string[] = [],
  ) {
    super(message);
  }
}

export function keysFileName(instanceId: string): string {
  return `lkup-keys-${instanceId}.lkupkeys`;
}

function normalized(passphrase: string): string {
  return passphrase.normalize("NFKC");
}

/** `null` when the passphrase is acceptable, else the error code. */
export function passphraseProblem(
  passphrase: string,
): "passphrase_too_short" | "passphrase_too_long" | null {
  const length = [...normalized(passphrase)].length;
  if (length < MIN_PASSPHRASE) return "passphrase_too_short";
  if (length > MAX_PASSPHRASE) return "passphrase_too_long";
  return null;
}

function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      normalized(passphrase),
      salt,
      32,
      { N: params.N, r: params.r, p: params.p, maxmem: 256 * params.N * params.r * params.p },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** Encrypts the payload with the passphrase into the text of a `.lkupkeys` file. */
export async function encryptKeys(payload: KeysPayload, passphrase: string): Promise<string> {
  const problem = passphraseProblem(passphrase);
  if (problem)
    throw new KeysError(problem, `the passphrase needs ${MIN_PASSPHRASE} characters or more`);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, KDF);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const file = {
    kdf: { ...KDF, salt: salt.toString("base64") },
    cipher: {
      name: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    },
    data: data.toString("base64"),
  };
  return `${KEYS_MAGIC}${JSON.stringify(file)}\n`;
}

function invalid(detail: string): KeysError {
  return new KeysError("invalid_keys_file", `not a LineKeeper Up keys file (${detail})`);
}

function b64(value: unknown, what: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw invalid(what);
  return Buffer.from(value, "base64");
}

/**
 * Decrypts a `.lkupkeys` file. `bad_passphrase` when the passphrase does not open it (GCM
 * refuses), `invalid_keys_file` for anything that is not such a file. The KDF parameters are read
 * from the file within sane bounds, so a crafted file cannot ask for gigabytes of memory.
 */
export async function decryptKeys(text: string, passphrase: string): Promise<KeysPayload> {
  if (!text.startsWith(KEYS_MAGIC)) throw invalid("header");
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(text.slice(KEYS_MAGIC.length)) as Record<string, unknown>;
  } catch {
    throw invalid("json");
  }
  const kdf = file.kdf as Record<string, unknown> | undefined;
  const cipherInfo = file.cipher as Record<string, unknown> | undefined;
  if (kdf?.name !== "scrypt" || cipherInfo?.name !== "aes-256-gcm") {
    throw invalid("algorithms");
  }
  const { N, r, p } = kdf;
  const pow2 =
    typeof N === "number" &&
    Number.isInteger(N) &&
    N >= 1024 &&
    N <= 1 << 20 &&
    (N & (N - 1)) === 0;
  if (!pow2 || typeof r !== "number" || typeof p !== "number") throw invalid("kdf");
  if (!Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 4) {
    throw invalid("kdf");
  }
  const salt = b64(kdf.salt, "salt");
  const iv = b64(cipherInfo.iv, "iv");
  const tag = b64(cipherInfo.tag, "tag");
  const data = b64(file.data, "data");
  if (iv.length !== 12 || tag.length !== 16 || salt.length < 8) throw invalid("cipher");
  const key = await deriveKey(passphrase, salt, { N: N as number, r, p });
  let plain: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    throw new KeysError("bad_passphrase", "the passphrase does not open this keys file");
  }
  let payload: KeysPayload;
  try {
    payload = JSON.parse(plain) as KeysPayload;
  } catch {
    throw invalid("payload");
  }
  if (
    typeof payload.instance_id !== "string" ||
    typeof payload.files !== "object" ||
    !payload.files
  ) {
    throw invalid("payload");
  }
  for (const name of KEY_FILES) {
    if (typeof payload.files[name] !== "string") throw invalid(`missing ${name}`);
  }
  if (!Array.isArray(payload.server_secrets)) payload.server_secrets = [];
  return payload;
}

/** The rows of `server_secret` worth carrying (every one but the bookkeeping of this file). */
export function serverSecrets(db: SqliteDriver | null): Array<{ name: string; value: string }> {
  if (!db) return [];
  try {
    return db
      .all<{ name: string; value: string }>("SELECT name, value FROM server_secret ORDER BY name")
      .filter((row) => row.name !== KEYS_SAVED_SECRET);
  } catch {
    // A database from before migration 0007 has no such table.
    return [];
  }
}

/** Reads the four files of the data directory; `keys_missing` names the ones that are not there. */
export function collectKeys(
  dataDir: string,
  instanceId: string,
  db: SqliteDriver | null,
  now: number,
): KeysPayload {
  const missing = KEY_FILES.filter((name) => !existsSync(join(dataDir, name)));
  if (missing.length > 0) {
    throw new KeysError("keys_missing", `missing in ${dataDir}: ${missing.join(", ")}`, missing);
  }
  const files = {} as Record<KeyFile, string>;
  for (const name of KEY_FILES) files[name] = readFileSync(join(dataDir, name)).toString("base64");
  return {
    instance_id: instanceId,
    created_at: new Date(now).toISOString(),
    files,
    server_secrets: serverSecrets(db),
  };
}

export function readKeysSavedAt(db: SqliteDriver): number | null {
  try {
    const row = db.get<{ value: string }>("SELECT value FROM server_secret WHERE name = $name", {
      name: KEYS_SAVED_SECRET,
    });
    const at = row ? Number(row.value) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

export function recordKeysSaved(db: SqliteDriver, at: number): void {
  db.run(
    "INSERT INTO server_secret (name, value) VALUES ($name, $value) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
    { name: KEYS_SAVED_SECRET, value: String(at) },
  );
}

/** The instance id of a data directory (`config.json`), or null when it has none. */
export function dataDirInstance(dataDir: string): string | null {
  try {
    const config = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")) as {
      instance_id?: unknown;
    };
    return typeof config.instance_id === "string" ? config.instance_id : null;
  } catch {
    return null;
  }
}

export interface InstallResult {
  /** Files written (the ones whose content changed). */
  written: KeyFile[];
  /** Where the replaced files were moved, or null when nothing was replaced. */
  movedAside: string | null;
  /** The instance whose keys were replaced (another one, with `force`). */
  replacedInstance: string | null;
}

/**
 * Puts the payload's files into `dataDir` (created when missing), each written under a temporary
 * name and renamed. When the directory already holds another instance's keys, it refuses
 * (`instance_mismatch`) unless `force`; files that differ are moved to `keys-replaced-<iso>/`
 * first, never deleted.
 */
export function installKeys(
  payload: KeysPayload,
  dataDir: string,
  opts: { force: boolean; now: number },
): InstallResult | { error: "instance_mismatch"; current: string } {
  const current = dataDirInstance(dataDir);
  if (current !== null && current !== payload.instance_id && !opts.force) {
    return { error: "instance_mismatch", current };
  }
  mkdirSync(dataDir, { recursive: true });
  const changed = KEY_FILES.filter((name) => {
    const path = join(dataDir, name);
    const next = Buffer.from(payload.files[name], "base64");
    return !existsSync(path) || !readFileSync(path).equals(next);
  });
  const toMove = changed.filter((name) => existsSync(join(dataDir, name)));
  let movedAside: string | null = null;
  if (toMove.length > 0) {
    movedAside = join(dataDir, `keys-replaced-${isoStamp(opts.now)}`);
    mkdirSync(movedAside, { recursive: true });
    for (const name of toMove) renameSync(join(dataDir, name), join(movedAside, name));
  }
  for (const name of changed) {
    writeFileAtomic(
      join(dataDir, name),
      Buffer.from(payload.files[name], "base64"),
      name === "ca.crt" ? 0o644 : 0o600,
    );
  }
  return {
    written: changed,
    movedAside,
    replacedInstance: current !== null && current !== payload.instance_id ? current : null,
  };
}

/**
 * Writes the payload's `server_secret` rows into a database of the same instance. Contracts
 * §121.13: the second factor's settings (`second_factor.*`, the policy) are the database's own —
 * the keys file only fills in one the database lacks, it never rolls a newer one back.
 */
export function installServerSecrets(db: SqliteDriver, payload: KeysPayload): number {
  let n = 0;
  db.transaction(() => {
    for (const row of payload.server_secrets) {
      if (typeof row?.name !== "string" || typeof row.value !== "string") continue;
      if (row.name === KEYS_SAVED_SECRET) continue;
      const settled = row.name.startsWith("second_factor.");
      const res = db.run(
        settled
          ? "INSERT INTO server_secret (name, value) VALUES ($name, $value) ON CONFLICT(name) DO NOTHING"
          : "INSERT INTO server_secret (name, value) VALUES ($name, $value) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
        { name: row.name, value: row.value },
      );
      if (res.changes > 0) n += 1;
    }
  });
  return n;
}
