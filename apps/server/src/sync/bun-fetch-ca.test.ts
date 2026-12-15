// Contracts §123, fact v5: Bun's `fetch` honours `tls: { ca }` for a private CA, and the CA is ADDED
// to the roots Bun already trusts (not substituted for them). The `lkup mcp` relay is a `lkup`
// subcommand, so it runs on Bun inside the single binary and needs no `node:https` fallback.
//
// vitest runs on Node, so the HTTPS server is `node:https` in this process (`listenTls`) and the
// client is a child `bun` process (a synchronous spawn would block the very server it talks to).

import { spawn } from "node:child_process";
import { type EventEmitter, once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenTls, otherCa, type TlsFront } from "./https.testkit.ts";

/** What the child reports for one `fetch`: the status, or the TLS error code. */
interface Outcome {
  status?: number;
  text?: string;
  code?: string;
}

// The child tries each case named on its command line: `none` (no option), `ca:<file>`, `host`
// (the same server by the name `localhost`, which the leaf does not carry, with `ca:<file>`).
const CHILD = `
const [url, ...cases] = process.argv.slice(2);
const out = {};
for (const spec of cases) {
  const [kind, file] = spec.split("=");
  const target = kind === "host" ? url.replace("127.0.0.1", "localhost") : url;
  const init = kind === "none" ? {} : { tls: { ca: await Bun.file(file).text() } };
  try {
    const res = await fetch(target, init);
    out[spec] = { status: res.status, text: await res.text() };
  } catch (err) {
    out[spec] = { code: err.code ?? String(err.message) };
  }
}
console.log(JSON.stringify(out));
`;

async function runBun(
  front: TlsFront,
  cases: string[],
  env: Record<string, string> = {},
): Promise<Record<string, Outcome>> {
  const script = join(front.dir, "child.mjs");
  writeFileSync(script, CHILD);
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.NODE_EXTRA_CA_CERTS;
  delete base.SSL_CERT_FILE;
  const child = spawn("bun", [script, `${front.url}/`, ...cases], { env: { ...base, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const [code] = (await once(child as unknown as EventEmitter, "close")) as [number | null];
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout) as Record<string, Outcome>;
}

describe("Bun fetch and a private CA (contracts §123, v5)", () => {
  let front: TlsFront;
  let strangerPath: string;
  beforeAll(async () => {
    front = await listenTls(() => new Response("hello", { status: 200 }));
    strangerPath = join(front.dir, "stranger.pem");
    writeFileSync(strangerPath, (await otherCa()).certPem);
  });
  afterAll(async () => {
    await front.close();
  });

  it("`tls.ca` makes the private CA trusted; without it, or with another CA, the certificate is refused", async () => {
    const out = await runBun(front, ["none", `ca=${front.caPath}`, `ca=${strangerPath}`]);
    expect(out.none).toEqual({ code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    expect(out[`ca=${front.caPath}`]).toEqual({ status: 200, text: "hello" });
    expect(out[`ca=${strangerPath}`]).toEqual({ code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
  });

  it("the host name is still checked: a trusted CA does not excuse a name the leaf does not carry", async () => {
    const out = await runBun(front, [`host=${front.caPath}`]);
    expect(out[`host=${front.caPath}`]).toEqual({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  });

  it("the CA is added to the roots Bun already trusts, not substituted for them", async () => {
    // Roots Bun takes from the environment (NODE_EXTRA_CA_CERTS) are part of what it trusts by
    // default. With `ca` set to ANOTHER certificate, a server signed by the environment's root must
    // still verify: had `ca` replaced the defaults it would not. (The bundled public roots cannot be
    // exercised without a call out of the machine; this is the same store.)
    const out = await runBun(front, [`ca=${strangerPath}`, "none"], {
      NODE_EXTRA_CA_CERTS: front.caPath,
    });
    expect(out[`ca=${strangerPath}`]).toEqual({ status: 200, text: "hello" });
    expect(out.none).toEqual({ status: 200, text: "hello" });
  });
});
