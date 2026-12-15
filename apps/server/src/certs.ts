// Local certificate authority and leaf certificate (plan 5.3), pure JS via @peculiar/x509 + WebCrypto.
// Works identically under Bun (server) and Node (vitest).
import "reflect-metadata";
import { isIP } from "node:net";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(globalThis.crypto);

export const SIGNING_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const IMPORT_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;

const DAY_MS = 86_400_000;
/** The root never changes (phones pin its SPKI), so it lives long. */
export const CA_VALIDITY_DAYS = 20 * 365;
/** Apple rejects TLS leaves valid for more than 825 days; 397 stays under every client's limit. */
export const LEAF_VALIDITY_DAYS = 397;
/** A leaf this close to expiry is reissued at the next start. */
export const LEAF_RENEW_BEFORE_DAYS = 30;
/** Tolerates clock skew between the server and the clients. */
const NOT_BEFORE_SKEW_MS = 5 * 60_000;

export type SanType = "dns" | "ip";

export interface SanEntry {
  type: SanType;
  value: string;
}

export interface PemKeyPair {
  /** PEM certificate. */
  certPem: string;
  /** PEM PKCS#8 private key. */
  keyPem: string;
}

/**
 * hostname, `<hostname>.local` when the hostname is a single label (Windows says `Omnibook`, macOS
 * already says `name.local`; the OS's own mDNS answers `<hostname>.local` on the LAN),
 * `<instance_id>.local`, 127.0.0.1, every LAN IPv4 and the extra names of contracts §51
 * (`LKUP_EXTRA_SANS` and the Addresses setting: a tailnet name, a DNS name the plant gave the PC,
 * the host's address for a container), de-duplicated.
 */
export function buildSanEntries(
  hostname: string,
  instanceId: string,
  lanIps: readonly string[],
  extra: readonly SanEntry[] = [],
): SanEntry[] {
  const entries: SanEntry[] = [];
  const seen = new Set<string>();
  const add = (type: SanType, raw: string): void => {
    const value = raw.trim();
    if (value.length === 0) {
      return;
    }
    const key = sanEntryKey({ type, value });
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    entries.push({ type, value });
  };
  add("dns", hostname);
  if (hostname.trim().length > 0 && !hostname.includes(".")) {
    add("dns", `${hostname.trim()}.local`);
  }
  add("dns", `${instanceId}.local`);
  add("ip", "127.0.0.1");
  for (const ip of [...lanIps].sort()) {
    add("ip", ip);
  }
  for (const entry of extra) {
    add(entry.type, entry.value);
  }
  return entries;
}

/** Contracts §51: at most this many extra names and addresses. */
export const MAX_EXTRA_SANS = 20;

/** RFC 1123 host name: labels of letters, digits and hyphens, 1–63 each, 253 in all. */
const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * One extra name or address for the certificate: a host name per RFC 1123 (lower-cased, a trailing
 * dot removed) or an IPv4/IPv6 literal (brackets around an IPv6 removed). `null` when it is
 * neither — a URL, a port, a path, a space, an empty string.
 */
export function parseSanValue(raw: string): SanEntry | null {
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.length === 0 || value.length > 253) return null;
  const family = isIP(value);
  if (family === 4 || family === 6) return { type: "ip", value };
  const name = value.endsWith(".") ? value.slice(0, -1) : value;
  if (name.length === 0 || name.length > 253) return null;
  const labels = name.split(".");
  if (!labels.every((label) => HOSTNAME_LABEL.test(label))) return null;
  // Digits only in the last label is a broken IP address, not a name (RFC 3696 §2).
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return null;
  return { type: "dns", value: name.toLowerCase() };
}

export interface ParsedExtraSans {
  /** The accepted entries, in the given order, de-duplicated. */
  entries: SanEntry[];
  /** The raw values refused (invalid, or beyond `MAX_EXTRA_SANS`), for the log and the page. */
  invalid: string[];
}

/** Validates a list of extra names and addresses (contracts §51); invalid ones are reported, not thrown. */
export function parseExtraSans(raw: readonly string[]): ParsedExtraSans {
  const entries: SanEntry[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const entry = parseSanValue(item);
    if (entry === null) {
      invalid.push(item.trim());
      continue;
    }
    const key = sanEntryKey(entry);
    if (seen.has(key)) continue;
    if (entries.length >= MAX_EXTRA_SANS) {
      invalid.push(item.trim());
      continue;
    }
    seen.add(key);
    entries.push(entry);
  }
  return { entries, invalid };
}

/**
 * `LKUP_EXTRA_SANS`: comma-separated (a semicolon separates too), each entry trimmed, empties
 * dropped. Whitespace inside an entry stays, so a typo such as `bad host` is refused and
 * reported instead of becoming two names.
 */
export function splitExtraSans(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function sanEntryKey(entry: SanEntry): string {
  const value = entry.type === "dns" ? entry.value.toLowerCase() : entry.value;
  return `${entry.type}:${value}`;
}

/** Order-independent comparison of two SAN sets. */
export function sameSan(a: readonly SanEntry[], b: readonly SanEntry[]): boolean {
  const keysA = a.map(sanEntryKey).sort();
  const keysB = b.map(sanEntryKey).sort();
  return keysA.length === keysB.length && keysA.every((key, i) => key === keysB[i]);
}

export async function createCa(instanceId: string, now: Date = new Date()): Promise<PemKeyPair> {
  const keys = await crypto.subtle.generateKey(SIGNING_ALGORITHM, true, ["sign", "verify"]);
  return createCaWithKeys(keys, instanceId, now);
}

/** Re-creates the CA certificate from an existing key (keeps the pinned SPKI). */
export async function createCaFromKey(
  keyPem: string,
  instanceId: string,
  now: Date = new Date(),
): Promise<PemKeyPair> {
  const privateKey = await importPrivateKeyPem(keyPem);
  const publicKey = await derivePublicKey(privateKey);
  return createCaWithKeys({ privateKey, publicKey }, instanceId, now);
}

async function createCaWithKeys(
  keys: CryptoKeyPair,
  instanceId: string,
  now: Date,
): Promise<PemKeyPair> {
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerial(),
    name: [{ CN: [`LineKeeper Up Local CA ${instanceId}`] }],
    notBefore: new Date(now.getTime() - NOT_BEFORE_SKEW_MS),
    notAfter: new Date(now.getTime() + CA_VALIDITY_DAYS * DAY_MS),
    signingAlgorithm: SIGNING_ALGORITHM,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true,
      ),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  return { certPem: cert.toString("pem"), keyPem: await exportPrivateKeyPem(keys.privateKey) };
}

export async function issueLeaf(
  ca: PemKeyPair,
  san: readonly SanEntry[],
  subjectCommonName: string,
  now: Date = new Date(),
): Promise<PemKeyPair> {
  const caCert = parseCertificate(ca.certPem);
  const caKey = await importPrivateKeyPem(ca.keyPem);
  const keys = await crypto.subtle.generateKey(SIGNING_ALGORITHM, true, ["sign", "verify"]);
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: randomSerial(),
    subject: [{ CN: [subjectCommonName] }],
    issuer: caCert.subject,
    notBefore: new Date(now.getTime() - NOT_BEFORE_SKEW_MS),
    notAfter: new Date(now.getTime() + LEAF_VALIDITY_DAYS * DAY_MS),
    signingAlgorithm: SIGNING_ALGORITHM,
    publicKey: keys.publicKey,
    signingKey: caKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension(san.map((e) => ({ type: e.type, value: e.value }))),
      await x509.AuthorityKeyIdentifierExtension.create(caCert),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  return { certPem: cert.toString("pem"), keyPem: await exportPrivateKeyPem(keys.privateKey) };
}

export function parseCertificate(pem: string): x509.X509Certificate {
  return new x509.X509Certificate(pem);
}

export function readSan(certPem: string): SanEntry[] {
  const ext = parseCertificate(certPem).getExtension(x509.SubjectAlternativeNameExtension);
  if (!ext) {
    return [];
  }
  const out: SanEntry[] = [];
  for (const name of ext.names.items) {
    if (name.type === "dns" || name.type === "ip") {
      out.push({ type: name.type, value: name.value });
    }
  }
  return out;
}

export function certificateNotAfter(certPem: string): Date {
  return parseCertificate(certPem).notAfter;
}

/** True when `leafPem` carries a valid signature by the key in `caPem` (dates are not checked). */
export async function isIssuedBy(leafPem: string, caPem: string): Promise<boolean> {
  const leaf = parseCertificate(leafPem);
  const ca = parseCertificate(caPem);
  try {
    return await leaf.verify({ publicKey: ca.publicKey, signatureOnly: true });
  } catch {
    return false;
  }
}

/**
 * `sha256:<base64>` over the DER SubjectPublicKeyInfo of the certificate. For the CA certificate this is
 * the value phones pin (plan 5.3) and what /api/health reports as `fingerprint`.
 */
export async function spkiFingerprint(certPem: string): Promise<string> {
  const spki = parseCertificate(certPem).publicKey.rawData;
  const digest = await crypto.subtle.digest("SHA-256", spki);
  return `sha256:${Buffer.from(digest).toString("base64")}`;
}

/** The leaf must be reissued when its SAN set differs from the expected one or it expires soon. */
export function leafNeedsReissue(
  leafPem: string,
  expectedSan: readonly SanEntry[],
  now: Date = new Date(),
): boolean {
  if (!sameSan(readSan(leafPem), expectedSan)) {
    return true;
  }
  const remaining = certificateNotAfter(leafPem).getTime() - now.getTime();
  return remaining < LEAF_RENEW_BEFORE_DAYS * DAY_MS;
}

async function exportPrivateKeyPem(key: CryptoKey): Promise<string> {
  const der = await crypto.subtle.exportKey("pkcs8", key);
  return x509.PemConverter.encode(der, "PRIVATE KEY");
}

async function importPrivateKeyPem(pem: string): Promise<CryptoKey> {
  const [der] = x509.PemConverter.decode(pem);
  if (!der) {
    throw new Error("private key PEM contains no block");
  }
  return crypto.subtle.importKey("pkcs8", der, IMPORT_ALGORITHM, true, ["sign"]);
}

/** WebCrypto has no direct private->public derivation; the JWK export carries the public coordinates. */
async function derivePublicKey(privateKey: CryptoKey): Promise<CryptoKey> {
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const { d: _d, key_ops: _ops, ...publicJwk } = jwk;
  return crypto.subtle.importKey("jwk", publicJwk, IMPORT_ALGORITHM, true, ["verify"]);
}

function randomSerial(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // Positive INTEGER: clear the sign bit and avoid a leading zero byte.
  bytes[0] = (bytes[0] ?? 0) & 0x7f || 0x01;
  return Buffer.from(bytes).toString("hex");
}
