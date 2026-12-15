// The relay's configuration, all from the environment (contracts §179.5). A platform without its key
// is simply not offered; a key that is set but wrong stops the start with a message that names the
// variable and never prints a value.

import { readFileSync } from "node:fs";
import { GOOGLE_TOKEN_URI, type ServiceAccount } from "./fcm.ts";
import { KID_RE, MIN_SECRET_LENGTH } from "./relay-key.ts";

export const DEFAULT_PORT = 8080;
export const DEFAULT_TOPIC = "net.linekeeper.up";

export interface RelayConfig {
  port: number;
  host: string;
  secret: string;
  /** Key ids that no longer verify. */
  revoked: ReadonlySet<string>;
  apns: {
    keyPem: string;
    keyId: string;
    teamId: string;
    topic: string;
    /** A fake or a proxy instead of Apple's hosts (a test seam); both environments. */
    origin: string | null;
  } | null;
  fcm: {
    account: ServiceAccount;
    /** A fake or a proxy instead of `fcm.googleapis.com` (a test seam). */
    origin: string | null;
  } | null;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

const APPLE_ID_RE = /^[A-Z0-9]{10}$/;

/** Reads the environment; throws `ConfigError` naming every problem found. */
export function loadConfig(
  env: Env,
  readText: (path: string) => string = (path) => readFileSync(path, "utf8"),
): RelayConfig {
  const problems: string[] = [];
  const text = (name: string): string | null => {
    const path = env[name];
    if (!path) return null;
    try {
      return readText(path);
    } catch {
      problems.push(`${name}: cannot read the file`);
      return null;
    }
  };

  const secret = env.LKUP_RELAY_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    problems.push(`LKUP_RELAY_SECRET: required, at least ${MIN_SECRET_LENGTH} characters`);
  }

  const port = env.PORT === undefined || env.PORT === "" ? DEFAULT_PORT : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push("PORT: not a port number");

  const revoked = new Set<string>();
  for (const kid of (env.LKUP_RELAY_REVOKED ?? "").split(/[\s,]+/).filter(Boolean)) {
    if (KID_RE.test(kid)) revoked.add(kid);
    else problems.push("LKUP_RELAY_REVOKED: a key id is 16 of a-z and 2-7");
  }

  let apns: RelayConfig["apns"] = null;
  const keyPem = text("LKUP_APNS_KEY");
  if (env.LKUP_APNS_KEY) {
    const keyId = env.LKUP_APNS_KEY_ID ?? "";
    const teamId = env.LKUP_APNS_TEAM_ID ?? "";
    if (!APPLE_ID_RE.test(keyId))
      problems.push("LKUP_APNS_KEY_ID: required with the key, 10 characters");
    if (!APPLE_ID_RE.test(teamId))
      problems.push("LKUP_APNS_TEAM_ID: required with the key, 10 characters");
    if (keyPem !== null) {
      apns = {
        keyPem,
        keyId,
        teamId,
        topic: env.LKUP_APNS_TOPIC || DEFAULT_TOPIC,
        origin: env.LKUP_APNS_ORIGIN || null,
      };
    }
  }

  let fcm: RelayConfig["fcm"] = null;
  const accountText = text("LKUP_FCM_SERVICE_ACCOUNT");
  if (accountText !== null) {
    const account = parseServiceAccount(accountText);
    if (account) fcm = { account, origin: env.LKUP_FCM_ORIGIN || null };
    else problems.push("LKUP_FCM_SERVICE_ACCOUNT: not a service-account JSON");
  }

  if (!apns && !fcm && problems.length === 0) {
    problems.push("no platform: set LKUP_APNS_KEY (with its ids) and/or LKUP_FCM_SERVICE_ACCOUNT");
  }
  if (problems.length > 0) throw new ConfigError(problems.join("; "));
  return { port, host: env.LKUP_RELAY_HOST || "0.0.0.0", secret, revoked, apns, fcm };
}

function parseServiceAccount(raw: string): ServiceAccount | null {
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    const { project_id, client_email, private_key, token_uri } = json;
    if (
      typeof project_id !== "string" ||
      typeof client_email !== "string" ||
      typeof private_key !== "string"
    ) {
      return null;
    }
    return {
      project_id,
      client_email,
      private_key,
      token_uri: typeof token_uri === "string" && token_uri ? token_uri : GOOGLE_TOKEN_URI,
    };
  } catch {
    return null;
  }
}
