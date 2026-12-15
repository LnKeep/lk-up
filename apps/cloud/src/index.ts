// @lkup/cloud — the push relay's process (contracts §179.5; apps/cloud/README.md). Reads the
// environment, builds the APNs and FCM senders, and serves the Hono application with Bun.serve.
// TLS is the proxy's job (Cloudflare Tunnel, a reverse proxy): the relay speaks plain HTTP.

import { ApnsClient } from "./apns.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { FcmClient } from "./fcm.ts";
import { createRelay } from "./relay.ts";
import type { Platform, PushSender } from "./request.ts";

const log = (line: string) => console.log(`[relay] ${line}`);

async function main(): Promise<number> {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[relay] configuration: ${err.message}`);
    return 1;
  }

  const senders: Partial<Record<Platform, PushSender>> = {};
  let apns: ApnsClient | null = null;
  try {
    if (config.apns) {
      const { origin, ...rest } = config.apns;
      apns = await ApnsClient.create({
        ...rest,
        ...(origin ? { origins: { production: origin, sandbox: origin } } : {}),
      });
      senders.ios = apns;
    }
    if (config.fcm) {
      senders.android = await FcmClient.create({
        account: config.fcm.account,
        ...(config.fcm.origin ? { origin: config.fcm.origin } : {}),
      });
    }
  } catch {
    console.error("[relay] configuration: a key file is not a usable private key");
    return 1;
  }

  const app = createRelay({ secret: config.secret, revoked: config.revoked, senders, log });
  const server = Bun.serve({
    port: config.port,
    hostname: config.host,
    fetch: app.fetch,
    // A push is a few hundred bytes; the route answers 413 past 8 KiB, Bun cuts off anything near 16.
    maxRequestBodySize: 16 * 1024,
    // An upstream call can take up to 8 s while the plant waits quietly.
    idleTimeout: 30,
  });
  log(
    `listening on ${server.hostname}:${server.port}, platforms ${Object.keys(senders).join(", ")}, ${config.revoked.size} revoked`,
  );

  return new Promise<number>((resolve) => {
    const stop = () => {
      void server.stop();
      apns?.close();
      resolve(0);
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[relay] fatal: ${err instanceof Error ? err.name : "error"}`);
    process.exit(1);
  },
);
