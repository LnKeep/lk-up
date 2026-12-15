// Contracts §179.3 (7c): the shape checks of the push relay card — the address and the key — which
// mirror the server's own (`checkRelayUrl`, `relayKeyId` in apps/server/src/sync/push-relay.ts).

import { describe, expect, it } from "vitest";
import { checkRelayUrl, relayKeyId } from "./push-relay.ts";

const KEY = `lkrelay_abcdefghijklmnop.${"A".repeat(43)}`;

describe("checkRelayUrl", () => {
  it("takes https, trims it and drops a trailing slash", () => {
    expect(checkRelayUrl("  https://push.example.com/  ")).toEqual({
      ok: true,
      url: "https://push.example.com",
    });
    expect(checkRelayUrl("https://push.example.com:8443/relay/")).toEqual({
      ok: true,
      url: "https://push.example.com:8443/relay",
    });
  });

  it("takes http only for a loopback host", () => {
    for (const host of ["127.0.0.1:9911", "localhost:9911", "[::1]:9911", "127.1.2.3"]) {
      expect(checkRelayUrl(`http://${host}`).ok, host).toBe(true);
    }
    for (const url of [
      "http://relay.example.com",
      "http://192.168.1.5",
      "http://10.0.0.1:8080",
      "ftp://relay.example.com",
    ]) {
      expect(checkRelayUrl(url).ok, url).toBe(false);
    }
  });

  it("refuses what is not an address: empty, words, credentials, a query, a fragment, too long", () => {
    for (const url of [
      "",
      "   ",
      "push.example.com",
      "https://",
      "https://user:pw@push.example.com",
      "https://push.example.com/?a=1",
      "https://push.example.com/#x",
      `https://push.example.com/${"a".repeat(2100)}`,
    ]) {
      expect(checkRelayUrl(url).ok, url).toBe(false);
    }
  });
});

describe("relayKeyId", () => {
  it("returns the 16-character id of a key lkrelay_<kid>.<sig>, whitespace around it ignored", () => {
    expect(relayKeyId(KEY)).toBe("abcdefghijklmnop");
    expect(relayKeyId(`\n ${KEY} \n`)).toBe("abcdefghijklmnop");
  });

  it("refuses a key of another shape", () => {
    for (const key of [
      "",
      "lkrelay_short",
      `lkrelay_abcdefghijklmnop.${"A".repeat(42)}`,
      `lkrelay_abcdefghijklmnop.${"A".repeat(44)}`,
      `lkrelay_ABCDEFGHIJKLMNOP.${"A".repeat(43)}`,
      `lkrelay_abcdefghijklmnop.${"A".repeat(42)}!`,
      `lkrelay_abcdefghijklmno1.${"A".repeat(43)}`,
      `lkup_abcdefghijklmnop.${"A".repeat(43)}`,
      "123456789:AAEbotToken",
    ]) {
      expect(relayKeyId(key), key).toBeNull();
    }
  });
});
