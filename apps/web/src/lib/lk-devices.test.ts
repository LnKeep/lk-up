// The device's QR and the address the phone's browser opens (contracts §146.1, STATUS → Next H.2):
// what is accepted as the QR of a LineKeeper On device (scheme, path, `n=`, an address on the plant's
// network) and the exact fragment the device's page reads (`n`, `link`, `asset` through
// `URLSearchParams`, as `lk-on/static/lkup-connect.html` does).

import { describe, expect, it } from "vitest";
import {
  assetLabel,
  type DeviceQr,
  deviceOpenUrl,
  isLanHost,
  lkDeviceState,
  parseDeviceQr,
} from "./lk-devices.ts";

const NONCE = "Yk3pQ8mZr1VwXc7tLs2NfA9uHdBeJg0o";
const QR = `http://192.168.1.44:5000/lkup-connect#n=${NONCE}`;
const KEY = `lkdev_${"Ab3_-".repeat(8)}xyz`;
const CONNECT =
  `lkup://device?url=${encodeURIComponent("https://192.168.1.10:8420")}` +
  `&fp=${encodeURIComponent("sha256:q+/Zm0=")}&id=01J9Z3M4Q8R2T6V0W5X7Y9ZHNT&key=${encodeURIComponent(KEY)}`;

describe("parseDeviceQr", () => {
  it("reads the QR the device shows: origin, host and code", () => {
    expect(parseDeviceQr(QR)).toEqual({
      origin: "http://192.168.1.44:5000",
      host: "192.168.1.44:5000",
      nonce: NONCE,
    });
  });

  it("takes https too, a name ending .local, and the text with spaces around it", () => {
    expect(parseDeviceQr(`  https://10.0.0.5/lkup-connect#n=${NONCE}\n`)).toEqual({
      origin: "https://10.0.0.5",
      host: "10.0.0.5",
      nonce: NONCE,
    });
    expect(parseDeviceQr(`http://linekeeper-660d.local:5000/lkup-connect#n=${NONCE}`)?.host).toBe(
      "linekeeper-660d.local:5000",
    );
  });

  it("drops every other key of the fragment: only n is carried on", () => {
    const qr = parseDeviceQr(`${QR}&link=lkup%3A%2F%2Fdevice%3Fkey%3Dx&asset=Evil`);
    expect(qr).toEqual({
      origin: "http://192.168.1.44:5000",
      host: "192.168.1.44:5000",
      nonce: NONCE,
    });
  });

  it("refuses anything that is not a device QR", () => {
    const refused = [
      "",
      "hello",
      // another scheme
      `lkup://connect?url=https%3A%2F%2F192.168.1.44&fp=sha256%3Ax&id=A`,
      `ftp://192.168.1.44/lkup-connect#n=${NONCE}`,
      `javascript:alert(1)//192.168.1.44/lkup-connect#n=${NONCE}`,
      // another path
      `http://192.168.1.44:5000/#n=${NONCE}`,
      `http://192.168.1.44:5000/lkup-connect/#n=${NONCE}`,
      `http://192.168.1.44:5000/lkup-connect/x#n=${NONCE}`,
      `http://192.168.1.44:5000/api/lkup/connect-qr#n=${NONCE}`,
      // no code, an empty one, a short one, one with a character no code has
      "http://192.168.1.44:5000/lkup-connect",
      "http://192.168.1.44:5000/lkup-connect#",
      "http://192.168.1.44:5000/lkup-connect#n=",
      "http://192.168.1.44:5000/lkup-connect#n=short",
      `http://192.168.1.44:5000/lkup-connect#n=${NONCE}%20%20`,
      `http://192.168.1.44:5000/lkup-connect?n=${NONCE}`,
      // a login in the address
      `http://pat:pw@192.168.1.44:5000/lkup-connect#n=${NONCE}`,
      // not on the plant's network
      `http://example.com/lkup-connect#n=${NONCE}`,
      `http://8.8.8.8:5000/lkup-connect#n=${NONCE}`,
      `http://127.0.0.1:5000/lkup-connect#n=${NONCE}`,
      `http://[::1]:5000/lkup-connect#n=${NONCE}`,
      `http://172.32.0.1:5000/lkup-connect#n=${NONCE}`,
      `http://192.169.1.1:5000/lkup-connect#n=${NONCE}`,
      `http://192.168.1.44.example.com/lkup-connect#n=${NONCE}`,
      `http://local/lkup-connect#n=${NONCE}`,
    ];
    for (const text of refused) expect(parseDeviceQr(text), text).toBeNull();
  });

  it("reads other spellings of an address as the address they are", () => {
    // WHATWG URL turns these into dotted decimal before the check
    expect(parseDeviceQr(`http://0xC0A8012C:5000/lkup-connect#n=${NONCE}`)?.host).toBe(
      "192.168.1.44:5000",
    );
    expect(parseDeviceQr(`http://0x7f000001/lkup-connect#n=${NONCE}`)).toBeNull();
  });
});

describe("isLanHost", () => {
  it("accepts the private IPv4 ranges and .local names only", () => {
    for (const host of [
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.1",
      "192.168.0.1",
    ]) {
      expect(isLanHost(host), host).toBe(true);
    }
    for (const host of [
      "11.0.0.1",
      "172.15.0.1",
      "172.32.0.1",
      "192.167.0.1",
      "169.254.1.1",
      "100.64.0.1",
      "999.1.1.1",
      "10.0.0",
      "localhost",
      "example.com",
      ".local",
      "-a.local",
    ]) {
      expect(isLanHost(host), host).toBe(false);
    }
    expect(isLanHost("Line-1.LOCAL")).toBe(true);
  });
});

describe("assetLabel", () => {
  it("is the code and the name, or the name of an asset with no code yet", () => {
    expect(assetLabel({ code: "A-12", name: "Press 3" })).toBe("A-12 Press 3");
    expect(assetLabel({ code: null, name: "Press 3" })).toBe("Press 3");
  });
});

describe("deviceOpenUrl", () => {
  const qr = parseDeviceQr(QR) as DeviceQr;

  it("is the QR's address with the link and the asset appended to the fragment", () => {
    const url = deviceOpenUrl(qr, CONNECT, "A-12 Press 3");
    expect(url).toBe(
      `http://192.168.1.44:5000/lkup-connect#n=${NONCE}` +
        `&link=${encodeURIComponent(CONNECT)}&asset=A-12%20Press%203`,
    );
    // the fragment alone: nothing reaches a server, and no query
    expect(new URL(url).search).toBe("");
  });

  it("is read back whole by the device's page (URLSearchParams on the fragment)", () => {
    const labels = [
      "A-12 Press 3",
      "Line 2 + 3 & «Ñandú» #4 100% 50%",
      "日本語 ライン",
      "a=b&n=evil",
    ];
    for (const label of labels) {
      const url = deviceOpenUrl(qr, CONNECT, label);
      const params = new URLSearchParams(new URL(url).hash.replace(/^#/, ""));
      expect([...params.keys()]).toEqual(["n", "link", "asset"]);
      expect(params.get("n")).toBe(NONCE);
      expect(params.get("link")).toBe(CONNECT);
      expect(params.get("asset")).toBe(label);
      // the device page then takes the target out of the link: the server, with the key beside it
      const link = new URL(params.get("link") ?? "");
      expect(link.protocol).toBe("lkup:");
      expect(link.searchParams.get("url")).toBe("https://192.168.1.10:8420");
      expect(link.searchParams.get("key")).toBe(KEY);
    }
  });

  it("keeps the QR's own scheme and port", () => {
    const https = parseDeviceQr(`https://10.0.0.5:8443/lkup-connect#n=${NONCE}`) as DeviceQr;
    expect(
      deviceOpenUrl(https, CONNECT, "X").startsWith(`https://10.0.0.5:8443/lkup-connect#n=`),
    ).toBe(true);
  });
});

describe("lkDeviceState", () => {
  it("is waiting until the first hello, then connected, and revoked beats both", () => {
    expect(lkDeviceState({ bound_at: null, revoked_at: null })).toBe("waiting");
    expect(lkDeviceState({ bound_at: 5, revoked_at: null })).toBe("connected");
    expect(lkDeviceState({ bound_at: null, revoked_at: 9 })).toBe("revoked");
    expect(lkDeviceState({ bound_at: 5, revoked_at: 9 })).toBe("revoked");
  });
});
