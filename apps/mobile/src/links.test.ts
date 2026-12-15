import { describe, expect, it } from "vitest";
import { parseAppLink, parseConnectLink } from "./links";

const CA = "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const ULID = "01J9ABCDEFGHJKMNPQRSTVWXYZ";
const LABEL = `https://qr.linekeeper.net/a/${ULID}?s=01M3E08H4A`;

describe("parseConnectLink", () => {
  it("reads the invite QR the phone camera hands to the app", () => {
    const link = `lkup://connect?url=${encodeURIComponent("https://192.168.1.68:8434")}&fp=${encodeURIComponent(CA)}&id=01M3E08H4A&invite=ABCD-EFGH`;
    expect(parseConnectLink(link)).toEqual({
      url: "https://192.168.1.68:8434",
      fingerprint: CA,
      instanceId: "01M3E08H4A",
      invite: "ABCD-EFGH",
    });
  });

  it("ignores links that are not a connect QR, labels and bare https URLs included", () => {
    expect(parseConnectLink("https://192.168.1.68:8434")).toBeNull();
    expect(parseConnectLink(LABEL)).toBeNull();
    expect(parseConnectLink("lkup://asset?url=https://x")).toBeNull();
    expect(parseConnectLink("")).toBeNull();
  });
});

describe("parseAppLink", () => {
  it("names a connect QR", () => {
    const link = `lkup://connect?url=${encodeURIComponent("https://192.168.1.68:8434")}&id=01M3E08H4A`;
    expect(parseAppLink(link)).toEqual({
      kind: "connect",
      qr: { url: "https://192.168.1.68:8434", instanceId: "01M3E08H4A" },
    });
    expect(parseAppLink("lkup://connect")).toBeNull();
  });

  it("passes a label of the printed host through as it came, http and any case of the host too", () => {
    expect(parseAppLink(LABEL)).toEqual({ kind: "label", url: LABEL });
    expect(parseAppLink(`  ${LABEL}\n`)).toEqual({ kind: "label", url: LABEL });
    const upper = `HTTPS://QR.LineKeeper.NET/a/${ULID}`;
    expect(parseAppLink(upper)).toEqual({ kind: "label", url: upper });
    expect(parseAppLink(`http://qr.linekeeper.net/l/${ULID}?s=1`)).toEqual({
      kind: "label",
      url: `http://qr.linekeeper.net/l/${ULID}?s=1`,
    });
  });

  it("turns the label page's lkup://<kind>/<id> button into the https label", () => {
    expect(parseAppLink(`lkup://a/${ULID}?s=01M3E08H4A`)).toEqual({ kind: "label", url: LABEL });
    expect(parseAppLink(`LKUP://P/${ULID}`)).toEqual({
      kind: "label",
      url: `https://qr.linekeeper.net/p/${ULID}`,
    });
    expect(parseAppLink(`lkup:l/${ULID}?s=x`)).toEqual({
      kind: "label",
      url: `https://qr.linekeeper.net/l/${ULID}?s=x`,
    });
  });

  it("ignores every other link", () => {
    expect(parseAppLink("https://linekeeper.net/up")).toBeNull();
    expect(parseAppLink("https://192.168.1.68:8434")).toBeNull();
    expect(parseAppLink(`https://qr.linekeeper.net.evil.example/a/${ULID}`)).toBeNull();
    expect(parseAppLink("lkup://asset?url=https://x")).toBeNull();
    expect(parseAppLink("lkup://a")).toBeNull();
    expect(parseAppLink(`lkup://a/${ULID}/more`)).toBeNull();
    expect(parseAppLink(`lkup://ab/${ULID}`)).toBeNull();
    expect(parseAppLink("mailto:x@y.example")).toBeNull();
    expect(parseAppLink("not a url")).toBeNull();
    expect(parseAppLink("")).toBeNull();
  });
});
