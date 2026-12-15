// Contracts §116.15: where a webhook may post. Schemes, credentials, length, the forms of the
// server's own listener (IPv6 and IPv4-mapped too), link-local refused, private and loopback on
// another port allowed.

import { hostname, networkInterfaces } from "node:os";
import { WEBHOOK_URL_MAX } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkWebhookUrl,
  DEFAULT_SELF,
  originOf,
  type SelfListener,
  selfListenerOf,
} from "./webhook-url.ts";

const SELF: SelfListener = { port: 8434, hosts: ["plant.example", "192.168.1.44", "fd00::44"] };
const err = (raw: unknown, self: SelfListener = SELF) => {
  const r = checkWebhookUrl(raw, self);
  return r.ok ? "ok" : r.error;
};

describe("scheme, shape and length", () => {
  it("accepts http and https with a host; refuses everything else", () => {
    expect(checkWebhookUrl("https://erp.example/hook", SELF)).toEqual({
      ok: true,
      url: "https://erp.example/hook",
    });
    expect(checkWebhookUrl("  http://erp.example:8080/in?x=1  ", SELF)).toEqual({
      ok: true,
      url: "http://erp.example:8080/in?x=1",
    });
    expect(err("ftp://erp.example/")).toBe("url_scheme");
    expect(err("file:///etc/passwd")).toBe("url_scheme");
    expect(err("javascript:alert(1)")).toBe("url_scheme");
    expect(err("erp.example/hook")).toBe("url_invalid");
    expect(err("")).toBe("url_invalid");
    expect(err("   ")).toBe("url_invalid");
    expect(err("http://")).toBe("url_invalid");
    expect(err(null)).toBe("url_invalid");
    expect(err(42)).toBe("url_invalid");
  });

  it("refuses credentials in the URL", () => {
    expect(err("https://user:pw@erp.example/")).toBe("url_credentials");
    expect(err("https://user@erp.example/")).toBe("url_credentials");
  });

  it("allows 2000 characters and refuses 2001", () => {
    const base = "https://erp.example/";
    expect(err(base + "a".repeat(WEBHOOK_URL_MAX - base.length))).toBe("ok");
    expect(err(base + "a".repeat(WEBHOOK_URL_MAX - base.length + 1))).toBe("url_invalid");
  });
});

describe("the server's own listener (url_self)", () => {
  it("refuses loopback in every spelling on the server's port", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "app.localhost",
      "127.0.0.1",
      "127.1.2.3",
      "127.1",
      "2130706433",
      "0x7f.0.0.1",
      "0.0.0.0",
      "[::1]",
      "[0:0:0:0:0:0:0:1]",
      "[::]",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
    ]) {
      expect(err(`https://${host}:8434/x`), host).toBe("url_self");
    }
  });

  it("refuses the names and addresses of the certificate, this machine's name and its addresses", () => {
    expect(err("https://plant.example:8434/")).toBe("url_self");
    expect(err("https://PLANT.example:8434/")).toBe("url_self");
    expect(err("https://192.168.1.44:8434/")).toBe("url_self");
    expect(err("https://[fd00::44]:8434/")).toBe("url_self");
    expect(err("https://[FD00:0:0:0:0:0:0:44]:8434/")).toBe("url_self");
    const name = hostname().toLowerCase();
    if (name) {
      expect(err(`https://${name}:8434/`)).toBe("url_self");
      expect(err(`https://${name}.local:8434/`)).toBe("url_self");
    }
    const mine = Object.values(networkInterfaces())
      .flat()
      .find((a) => a?.family === "IPv4");
    if (mine) expect(err(`http://${mine.address}:8434/`)).toBe("url_self");
  });

  it("the effective port decides: an implicit 443 or 80 counts, another port does not", () => {
    const on443: SelfListener = { port: 443, hosts: [] };
    expect(err("https://localhost/hook", on443)).toBe("url_self");
    expect(err("https://localhost:443/hook", on443)).toBe("url_self");
    expect(err("https://localhost:8443/hook", on443)).toBe("ok");
    const on80: SelfListener = { port: 80, hosts: [] };
    expect(err("http://127.0.0.1/hook", on80)).toBe("url_self");
    expect(err("https://127.0.0.1/hook", on80)).toBe("ok");
    // the default listener when the app has no server info
    expect(err("https://localhost:8420/", DEFAULT_SELF)).toBe("url_self");
    expect(err("https://localhost:8421/", DEFAULT_SELF)).toBe("ok");
  });

  it("loopback and this machine on another port are allowed: a script on this PC is the use", () => {
    expect(err("http://127.0.0.1:9000/hook")).toBe("ok");
    expect(err("http://localhost:3000/hook")).toBe("ok");
    expect(err("http://[::1]:9000/hook")).toBe("ok");
    expect(err("http://192.168.1.44:9000/hook")).toBe("ok");
    expect(err("https://plant.example:9443/hook")).toBe("ok");
  });

  it("selfListenerOf takes the port and the names of the certificate", () => {
    expect(
      selfListenerOf({ port: 8434, san: [{ value: "plant.example" }, { value: "10.0.0.2" }] }),
    ).toEqual({ port: 8434, hosts: ["plant.example", "10.0.0.2"] });
    expect(selfListenerOf(undefined)).toEqual(DEFAULT_SELF);
  });
});

describe("link-local (url_link_local)", () => {
  it("refuses 169.254.0.0/16 and fe80::/10 on any port", () => {
    for (const host of [
      "169.254.169.254",
      "169.254.0.1",
      "[fe80::1]",
      "[febf::1]",
      "[FE80:0:0:0:1:2:3:4]",
      "[::ffff:169.254.169.254]",
    ]) {
      expect(err(`http://${host}/latest/meta-data`), host).toBe("url_link_local");
      expect(err(`http://${host}:8080/x`), host).toBe("url_link_local");
    }
  });

  it("other private ranges and the neighbours of link-local are allowed", () => {
    for (const host of [
      "10.0.0.5",
      "172.16.3.4",
      "192.168.8.100",
      "169.253.1.1",
      "169.255.1.1",
      "[fd12::1]",
      "[fec0::1]",
    ]) {
      expect(err(`http://${host}:9000/hook`), host).toBe("ok");
    }
  });
});

describe("properties", () => {
  it("any IPv4 in 169.254/16 is link-local, any in 10/8 allowed, whatever the port and path", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 1, max: 65535 }),
        fc.constantFrom("", "/", "/a/b?c=d"),
        (a, b, port, path) => {
          expect(err(`http://169.254.${a}.${b}:${port}${path}`)).toBe("url_link_local");
          expect(err(`http://10.${a}.${b}.1:${port === 8434 ? 8435 : port}${path}`)).toBe("ok");
        },
      ),
      { numRuns: 200 },
    );
  });

  it("any 127/8 address on the server's port is the server; on another port it is allowed", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        (a, b, c) => {
          expect(err(`https://127.${a}.${b}.${c}:8434/x`)).toBe("url_self");
          expect(err(`https://127.${a}.${b}.${c}:8435/x`)).toBe("ok");
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("originOf", () => {
  it("keeps the scheme, host and port and nothing of the path (a Slack URL's path is its secret)", () => {
    expect(originOf("https://hooks.slack.com/services/T000/B000/XXXX?x=1")).toBe(
      "https://hooks.slack.com",
    );
    expect(originOf("http://127.0.0.1:9000/in")).toBe("http://127.0.0.1:9000");
    expect(originOf("not a url")).toBe("");
  });
});
