// A fake OpenID Provider over TLS, for the single sign-on e2e test only (contracts §120, «Tests»):
//
//   bun apps/server/scripts/fake-idp.ts
//
// Standalone, nothing of the server runs here. It makes a CA and a leaf for 127.0.0.1 with `certs.ts`
// (the server under test is given the CA through Settings → Sign-in, so Bun's `tls.ca` is exercised
// for real), serves `createFakeIdp`'s app (the testkit of the unit tests: discovery, `/jwks`,
// `/authorize`, `/token`, `POST /_test/next` to queue the next identity) with `Bun.serve({ port: 0,
// tls })`, and prints ONE line of JSON on stdout when it is ready:
//
//   { "issuer": "https://127.0.0.1:<port>", "ca_pem": "...", "client_id": "...", "client_secret": "..." }
//
// The client id and secret are fixed test values (override: LKUP_FAKE_IDP_CLIENT_ID / _SECRET). The
// port is ephemeral, so no track's port range is ever taken. Nothing is written to disk: the keys
// and certificates live in memory. It stops on SIGTERM / SIGINT and when its stdin closes — the
// spec that spawned it holds the pipe, so a crashed run leaves no process behind.

import { createCa, issueLeaf } from "../src/certs.ts";
import { createFakeIdp } from "../src/sync/sso-testkit.ts";

const CLIENT_ID = process.env.LKUP_FAKE_IDP_CLIENT_ID ?? "lkup-e2e-client";
const CLIENT_SECRET = process.env.LKUP_FAKE_IDP_CLIENT_SECRET ?? "lkup-e2e-secret-0123456789";

const ca = await createCa("fake-idp");
const leaf = await issueLeaf(ca, [{ type: "ip", value: "127.0.0.1" }], "fake-idp");

// The issuer names the port, which exists only once the listener does: answer from a handler that
// is swapped in right after.
let handler: (req: Request) => Response | Promise<Response> = () =>
  new Response("starting", { status: 503 });
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  tls: { cert: leaf.certPem, key: leaf.keyPem },
  fetch: (req) => handler(req),
});
const issuer = `https://127.0.0.1:${server.port}`;
const idp = createFakeIdp({
  issuer,
  alg: "RS256",
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  now: () => Date.now(),
});
handler = (req) => idp.app.fetch(req);

process.stdout.write(
  `${JSON.stringify({ issuer, ca_pem: ca.certPem, client_id: CLIENT_ID, client_secret: CLIENT_SECRET })}\n`,
);

const stop = (): void => {
  void server.stop(true);
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.stdin.resume();
