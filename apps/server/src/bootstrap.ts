// First-run bootstrap of the data directory (plan 5.3): layout, instance identity and key, epoch,
// local CA + leaf certificate. Idempotent: every start re-validates and only reissues the leaf.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSanEntries,
  certificateNotAfter,
  createCa,
  createCaFromKey,
  isIssuedBy,
  issueLeaf,
  leafNeedsReissue,
  type PemKeyPair,
  parseExtraSans,
  type SanEntry,
  spkiFingerprint,
} from "./certs.ts";
import { lanIPv4Addresses, localHostname } from "./net.ts";
import { isUlid, ulid } from "./ulid.ts";

export const DATA_SUBDIRS = [
  "blobs",
  "backups/snapshots",
  "backups/journal",
  "backups/blobs",
  "models",
  "logs",
] as const;

export const FILES = {
  config: "config.json",
  instanceKey: "instance.key",
  caCert: "ca.crt",
  caKey: "ca.key",
  serverCert: "server.crt",
  serverKey: "server.key",
  database: "lkup.db",
} as const;

/**
 * `config.json`: the instance identity. The epoch lives in the `epochs` table of lkup.db (plan 5.2);
 * a phase-0 file still carrying `epoch` is imported into that table once and then ignored.
 */
export interface InstanceConfig {
  v: 1;
  instance_id: string;
  /** Phase-0 files only; never written any more. */
  epoch?: string;
  created_at: string;
  /**
   * Contracts §51: the Addresses setting — extra names and addresses the leaf certificate carries
   * (Settings → Server → Addresses, `PATCH /api/admin/server`). Kept here, beside the identity,
   * because it is this server's, never a replica's; `LKUP_EXTRA_SANS` adds to it.
   */
  extra_sans?: string[];
}

/** `instance.key`: Ed25519 pair that will sign receipts and manifests (plan 5.2, 5.3). */
export interface InstanceKeyFile {
  v: 1;
  alg: "Ed25519";
  instance_id: string;
  created_at: string;
  public_jwk: JsonWebKey;
  private_jwk: JsonWebKey;
}

export interface BootstrapOptions {
  hostname?: string;
  lanIps?: readonly string[];
  /** `LKUP_EXTRA_SANS` (contracts §51), raw; joined with `config.json`'s `extra_sans`. */
  extraSans?: readonly string[];
  now?: Date;
  log?: (message: string) => void;
}

export interface BootstrapResult {
  dataDir: string;
  instanceId: string;
  /** `epoch` from a phase-0 config.json, for a one-time import into the `epochs` table. */
  legacyEpoch: string | undefined;
  /** `sha256:<base64>` of the CA SubjectPublicKeyInfo. */
  fingerprint: string;
  san: SanEntry[];
  /** The Addresses setting as stored in `config.json` (contracts §51). */
  extraSans: string[];
  /** `LKUP_EXTRA_SANS` as given. */
  extraSansEnv: string[];
  /** Extra entries refused (invalid or beyond the limit), from either source. */
  extraSansInvalid: string[];
  /** Expiry of the leaf certificate. */
  leafNotAfter: Date;
  firstRun: boolean;
  leafReissued: boolean;
  tls: {
    keyPem: string;
    /** Leaf followed by the CA certificate, as served to clients. */
    certChainPem: string;
    /** The CA certificate alone, for `GET /api/trust/ca.crt`. */
    caCertPem: string;
  };
  instanceKeys: CryptoKeyPair;
}

const KEY_MODE = 0o600;
const CERT_MODE = 0o644;

export async function bootstrap(
  dataDir: string,
  options: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const now = options.now ?? new Date();
  const log = options.log ?? (() => {});
  const hostname = options.hostname ?? localHostname();
  const lanIps = options.lanIps ?? lanIPv4Addresses();

  ensureLayout(dataDir);

  const configPath = join(dataDir, FILES.config);
  const firstRun = !existsSync(configPath);
  const config = firstRun ? createConfig(configPath, now) : readConfig(configPath);
  if (firstRun) {
    log(`new instance ${config.instance_id}`);
  }

  const instanceKeys = await ensureInstanceKey(
    join(dataDir, FILES.instanceKey),
    config.instance_id,
    now,
    log,
  );

  const ca = await ensureCa(dataDir, config.instance_id, now, log);
  const extraSansEnv = [...(options.extraSans ?? [])];
  const extra = parseExtraSans([...extraSansEnv, ...(config.extra_sans ?? [])]);
  for (const bad of extra.invalid) {
    log(`warning: ignoring extra address "${bad}": not a host name or an IP address`);
  }
  const san = buildSanEntries(hostname, config.instance_id, lanIps, extra.entries);
  const { leaf, reissued } = await ensureLeaf(dataDir, ca, san, hostname, now, log);

  return {
    dataDir,
    instanceId: config.instance_id,
    legacyEpoch: config.epoch,
    fingerprint: await spkiFingerprint(ca.certPem),
    san,
    extraSans: [...(config.extra_sans ?? [])],
    extraSansEnv,
    extraSansInvalid: extra.invalid,
    leafNotAfter: certificateNotAfter(leaf.certPem),
    firstRun,
    leafReissued: reissued,
    tls: {
      keyPem: leaf.keyPem,
      certChainPem: `${leaf.certPem.trim()}\n${ca.certPem.trim()}\n`,
      caCertPem: ca.certPem,
    },
    instanceKeys,
  };
}

export function ensureLayout(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  for (const sub of DATA_SUBDIRS) {
    mkdirSync(join(dataDir, sub), { recursive: true });
  }
}

function createConfig(path: string, now: Date): InstanceConfig {
  const config: InstanceConfig = {
    v: 1,
    instance_id: ulid(now.getTime()),
    created_at: now.toISOString(),
  };
  writeFileAtomic(path, `${JSON.stringify(config, null, 2)}\n`, KEY_MODE);
  return config;
}

export function readConfig(path: string): InstanceConfig {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("instance_id" in parsed) ||
    typeof parsed.instance_id !== "string" ||
    !isUlid(parsed.instance_id)
  ) {
    throw new Error(`${path} is not a valid instance config (instance_id must be a ULID)`);
  }
  const legacyEpoch =
    "epoch" in parsed && typeof parsed.epoch === "string" ? parsed.epoch : undefined;
  if (legacyEpoch !== undefined && !isUlid(legacyEpoch)) {
    throw new Error(`${path} has an invalid epoch (must be a ULID)`);
  }
  if ("extra_sans" in parsed && parsed.extra_sans !== undefined) {
    const list = parsed.extra_sans;
    if (!Array.isArray(list) || !list.every((v) => typeof v === "string")) {
      throw new Error(`${path} has an invalid extra_sans (must be a list of strings)`);
    }
  }
  return parsed as InstanceConfig;
}

/**
 * Contracts §51: stores the Addresses setting in `config.json` (write-then-rename, mode 0600 like
 * the identity). Everything else in the file is kept as it was.
 */
export function writeExtraSans(dataDir: string, extraSans: readonly string[]): InstanceConfig {
  const path = join(dataDir, FILES.config);
  const config = readConfig(path);
  const next: InstanceConfig = { ...config, extra_sans: [...extraSans] };
  if (extraSans.length === 0) delete next.extra_sans;
  writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, KEY_MODE);
  return next;
}

/** The CA pair from the data directory (never created here: `bootstrap` did that). */
export function readCa(dataDir: string): PemKeyPair {
  return {
    certPem: readFileSync(join(dataDir, FILES.caCert), "utf8"),
    keyPem: readFileSync(join(dataDir, FILES.caKey), "utf8"),
  };
}

async function ensureInstanceKey(
  path: string,
  instanceId: string,
  now: Date,
  log: (message: string) => void,
): Promise<CryptoKeyPair> {
  const alg = { name: "Ed25519" } as const;
  if (existsSync(path)) {
    const file: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      typeof file !== "object" ||
      file === null ||
      !("private_jwk" in file) ||
      !("public_jwk" in file) ||
      typeof file.private_jwk !== "object" ||
      typeof file.public_jwk !== "object"
    ) {
      throw new Error(`${path} is not a valid instance key file`);
    }
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      file.private_jwk as JsonWebKey,
      alg,
      true,
      ["sign"],
    );
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      file.public_jwk as JsonWebKey,
      alg,
      true,
      ["verify"],
    );
    return { privateKey, publicKey };
  }

  const keys = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const privateJwk = stripJwk(await crypto.subtle.exportKey("jwk", keys.privateKey));
  const publicJwk = stripJwk(await crypto.subtle.exportKey("jwk", keys.publicKey));
  const file: InstanceKeyFile = {
    v: 1,
    alg: "Ed25519",
    instance_id: instanceId,
    created_at: now.toISOString(),
    public_jwk: publicJwk,
    private_jwk: privateJwk,
  };
  writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`, KEY_MODE);
  log(`instance key created (${path})`);
  return keys;
}

/** Keeps only the portable JWK members so the key re-imports under any WebCrypto implementation. */
function stripJwk(jwk: JsonWebKey): JsonWebKey {
  const out: JsonWebKey = { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
  if (jwk.d !== undefined) {
    out.d = jwk.d;
  }
  return out;
}

async function ensureCa(
  dataDir: string,
  instanceId: string,
  now: Date,
  log: (message: string) => void,
): Promise<PemKeyPair> {
  const certPath = join(dataDir, FILES.caCert);
  const keyPath = join(dataDir, FILES.caKey);
  const haveCert = existsSync(certPath);
  const haveKey = existsSync(keyPath);
  if (haveCert && haveKey) {
    return { certPem: readFileSync(certPath, "utf8"), keyPem: readFileSync(keyPath, "utf8") };
  }
  if (haveCert && !haveKey) {
    // Never silently replace a CA that phones may have pinned.
    throw new Error(
      `${certPath} exists but ${keyPath} is missing: restore ca.key from the keys backup, ` +
        "or delete ca.crt to start a new CA (every phone will have to trust the server again)",
    );
  }
  let ca: PemKeyPair;
  if (haveKey) {
    ca = await createCaFromKey(readFileSync(keyPath, "utf8"), instanceId, now);
    log("CA certificate re-created from the existing ca.key (fingerprint unchanged)");
  } else {
    ca = await createCa(instanceId, now);
    log("local CA created");
  }
  writeFileAtomic(keyPath, ca.keyPem, KEY_MODE);
  writeFileAtomic(certPath, ca.certPem, CERT_MODE);
  return ca;
}

export async function ensureLeaf(
  dataDir: string,
  ca: PemKeyPair,
  san: readonly SanEntry[],
  hostname: string,
  now: Date,
  log: (message: string) => void,
): Promise<{ leaf: PemKeyPair; reissued: boolean }> {
  const certPath = join(dataDir, FILES.serverCert);
  const keyPath = join(dataDir, FILES.serverKey);
  if (existsSync(certPath) && existsSync(keyPath)) {
    const certPem = readFileSync(certPath, "utf8");
    let reason: string | undefined;
    if (!(await isIssuedBy(certPem, ca.certPem))) {
      reason = "not signed by the current CA";
    } else if (leafNeedsReissue(certPem, san, now)) {
      reason = "addresses changed or certificate expiring";
    }
    if (reason === undefined) {
      return { leaf: { certPem, keyPem: readFileSync(keyPath, "utf8") }, reissued: false };
    }
    log(`reissuing server certificate: ${reason}`);
  } else {
    log("issuing server certificate");
  }
  const leaf = await issueLeaf(ca, san, hostname, now);
  writeFileAtomic(keyPath, leaf.keyPem, KEY_MODE);
  writeFileAtomic(certPath, leaf.certPem, CERT_MODE);
  return { leaf, reissued: true };
}

/** Write-then-rename so a crash never leaves a half-written key; mode is best effort on Windows. */
function writeFileAtomic(path: string, content: string, mode: number): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { mode });
  try {
    chmodSync(tmp, mode);
  } catch {
    // Windows has no POSIX modes; NTFS ACLs of the data directory apply instead.
  }
  renameSync(tmp, path);
}
