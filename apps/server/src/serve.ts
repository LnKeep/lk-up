// `lkup serve` (plan 5.1, 5.3; docs/PHASE1_CONTRACTS.md §14): bootstrap the data directory, open
// the sync runtime over lkup.db, serve HTTPS with the local CA chain, attach the WebSocket feed.
// Bun only; the testable application lives in app.ts. `startServer` is what the embedded CLI's
// `serve` command delegates to; it resolves with the exit code once the server has stopped.

import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { CliIo } from "@lkup/cli";
import { exportPublicKeyB64, type KeyPair } from "@lkup/sync";
import { createBunWebSocket, getConnInfo } from "hono/bun";
import { createAddressBook, type TlsMaterial } from "./addresses.ts";
import { createApp } from "./app.ts";
import { bootstrap } from "./bootstrap.ts";
import type { SanEntry } from "./certs.ts";
import { loadConfig, type ServerConfig } from "./config.ts";
import { seedDemoAtStart } from "./demo/seed.ts";
import { embeddedWebSource } from "./embedded-web.ts";
import { automaticLinkUrl } from "./link-url.ts";
import { lanIPv4Addresses, localHostname } from "./net.ts";
import { watchNetwork } from "./network-watch.ts";
import { refuseIfServerRuns, removePidFile, writePidFile } from "./pidfile.ts";
import { SCHEMA_VERSION } from "./schema-version.ts";
import { dirWebSource, type WebSource } from "./static.ts";
import { serverAddresses } from "./sync/admin.ts";
import { REQUEST_BODY_MAX } from "./sync/blobs.ts";
import { serverPolicies } from "./sync/policies.ts";
import { SyncRuntime } from "./sync/runtime.ts";
import { SERVER_IDLE_TIMEOUT_S } from "./timeouts.ts";
import { resolveVersion } from "./version.ts";
import { waitForLanAddress } from "./wait-for-network.ts";

function selectWebSource(config: ServerConfig, log: (message: string) => void): WebSource | null {
  if (config.webDir !== undefined) {
    if (existsSync(join(config.webDir, "index.html"))) {
      return dirWebSource(config.webDir);
    }
    log(`warning: LKUP_WEB_DIR=${config.webDir} has no index.html; falling back`);
  }
  return embeddedWebSource();
}

async function toKeyPair(keys: CryptoKeyPair): Promise<KeyPair> {
  return {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    publicKeyB64: await exportPublicKeyB64(keys.publicKey),
  };
}

/**
 * Runs the server until SIGINT/SIGTERM and resolves with the exit code (0). Configuration comes
 * from `io.env` (`LKUP_*`), logs go to `io.stdout`; a start-up failure rejects.
 */
export async function startServer(io: CliIo): Promise<number> {
  const log = (message: string): void => {
    io.stdout.write(`[lkup] ${message}\n`);
  };
  const version = resolveVersion();
  const config = loadConfig(io.env, { cwd: io.cwd });
  log(`LineKeeper Up server v${version}, mode ${config.mode}`);
  log(`data dir ${config.dataDir}`);
  // Before the CA, the keys or the database are touched: one server per data directory.
  refuseIfServerRuns(config.dataDir);

  const startedAt = Date.now();
  const hostname = localHostname();
  let lanIps = lanIPv4Addresses();
  // Contracts §133: the leaf is issued from these addresses, so a service that starts with Windows
  // waits for the Wi-Fi first (LKUP_WAIT_FOR_NETWORK, off unless set).
  if (config.waitForNetworkSeconds > 0) {
    lanIps = await waitForLanAddress({ seconds: config.waitForNetworkSeconds, log });
  }
  const boot = await bootstrap(config.dataDir, {
    log,
    hostname,
    lanIps,
    extraSans: config.extraSans,
  });
  // Contracts §32: links in messages go to a plant-network address of the certificate, unless
  // the org sets `settings.link_url`.
  const autoLinkUrl = (san: readonly SanEntry[]): string | null =>
    automaticLinkUrl(serverAddresses(san, config.port), networkInterfaces());
  const runtime = await SyncRuntime.open({
    dataDir: config.dataDir,
    instanceId: boot.instanceId,
    instanceKey: await toKeyPair(boot.instanceKeys),
    policies: serverPolicies(),
    legacyEpoch: boot.legacyEpoch,
    firstInvite: config.firstInvite,
    newOrgModules: config.newOrgModules,
    retentionDays: config.retentionDays,
    log,
    notify: { publicUrl: autoLinkUrl(boot.san) },
    serverVersion: version,
  });
  // Contracts §31: `lkup restore-keys` refuses to run while this file names a live server.
  writePidFile(config.dataDir);
  // Contracts §33: the demo plant, after the first-run seed and before anyone can connect.
  if (config.demo) {
    try {
      await seedDemoAtStart(runtime, log);
    } catch (err) {
      runtime.close();
      removePidFile(config.dataDir);
      throw err;
    }
  }

  const web = selectWebSource(config, log);
  const { upgradeWebSocket, websocket } = createBunWebSocket();

  // Contracts §51: a change of the Addresses setting reissues the leaf; Bun's `server.reload()`
  // keeps the TLS context, so the listener is stopped and bound again on the same port with the
  // new key and chain (a few milliseconds; open connections, WebSockets included, reconnect by
  // themselves). The response to the PATCH leaves first.
  let server: ReturnType<typeof Bun.serve> | undefined;
  let tls: TlsMaterial = { keyPem: boot.tls.keyPem, certChainPem: boot.tls.certChainPem };
  const listen = (): ReturnType<typeof Bun.serve> =>
    Bun.serve({
      hostname: config.host,
      port: config.port,
      fetch: app.fetch,
      websocket,
      // Contracts §74.1: the 200 MB file cap in one restricted upload; other routes keep 128 MiB.
      maxRequestBodySize: REQUEST_BODY_MAX,
      // Contracts §132: Bun's default is 10 s of silence, and an SSE stream is quiet for 25 s
      // between keep-alive comments; the default cut every idle stream after ten seconds.
      idleTimeout: SERVER_IDLE_TIMEOUT_S,
      tls: { key: tls.keyPem, cert: tls.certChainPem },
    });
  const applyTls = async (next: TlsMaterial): Promise<void> => {
    await Bun.sleep(300);
    if (!server) throw new Error("the server is stopping");
    tls = next;
    server.stop(true);
    let lastError: unknown;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        server = listen();
        return;
      } catch (err) {
        lastError = err;
        await Bun.sleep(100);
      }
    }
    // The port could not be bound again: let the service manager bring the server back.
    log(
      `fatal: could not listen again on port ${config.port} after the certificate change: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
    runtime.close();
    removePidFile(config.dataDir);
    process.exit(1);
  };
  const addresses = createAddressBook({
    dataDir: config.dataDir,
    instanceId: boot.instanceId,
    hostname,
    lanIps,
    initial: boot,
    applyTls,
    log,
  });

  const app = createApp({
    version,
    schemaVersion: SCHEMA_VERSION,
    instanceId: boot.instanceId,
    epoch: () => runtime.epoch,
    fingerprint: boot.fingerprint,
    mode: config.mode,
    web,
    caCertPem: boot.tls.caCertPem,
    startedAt,
    hostname,
    sync: runtime,
    upgradeWebSocket,
    minClientVersion: config.minClientVersion,
    offlineLimitS: config.offlineLimitS,
    // Plan 5.5: the audit log records the peer address of sign-ins and admin actions.
    clientIp: (c) => {
      try {
        return getConnInfo(c).remote.address ?? null;
      } catch {
        return null;
      }
    },
    serverInfo: {
      dataDir: config.dataDir,
      san: boot.san,
      port: config.port,
      host: config.host,
      retentionDays: config.retentionDays,
      addresses,
    },
  });

  server = listen();

  log(`instance ${boot.instanceId}, epoch ${runtime.epoch}`);
  log(`CA fingerprint ${boot.fingerprint}`);
  log(`web: ${web === null ? "no build available (built-in page)" : web.description}`);
  log(`links in messages: ${runtime.linkUrl() ?? "none"}`);
  log(`listening on https://${config.host}:${config.port}`);
  for (const entry of boot.san) {
    log(`  https://${entry.value}:${config.port}/`);
  }

  // Contracts §200: another network, another address: the certificate, the address list, the plant
  // QR and the links in messages follow without a restart.
  const stopWatching = watchNetwork({
    initial: lanIps,
    log,
    onChange: async (lan) => {
      log(`network addresses are now ${lan.join(", ")}`);
      const { san } = await addresses.setLanIps(lan);
      runtime.automaticLinkUrl = autoLinkUrl(san);
      log(`links in messages: ${runtime.linkUrl() ?? "none"}`);
    },
  });

  return new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = (signal: string): void => {
      if (stopping) {
        return;
      }
      stopping = true;
      log(`${signal}: shutting down`);
      stopWatching();
      const listener = server;
      server = undefined;
      listener?.stop(true);
      runtime.close();
      removePidFile(config.dataDir);
      resolve(0);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  });
}
