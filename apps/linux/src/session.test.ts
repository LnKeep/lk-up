import { beforeAll, describe, expect, it } from "vitest";
import { activateLocale } from "./i18n.ts";
import { formatConnectQr, plantQrOf, qrSvg } from "./plant-qr.ts";
import {
  errorText,
  normalizeInviteCode,
  refusalText,
  type SessionState,
  sessionText,
  WAITING,
} from "./session.ts";

// The pure parts of W2b (contracts §129): the invite code, the session words, the plant QR text.

beforeAll(async () => {
  await activateLocale("en");
});

describe("normalizeInviteCode", () => {
  it("accepts the spellings a person types", () => {
    expect(normalizeInviteCode("abcd-efgh")).toBe("ABCD-EFGH");
    expect(normalizeInviteCode(" ABCDEFGH ")).toBe("ABCD-EFGH");
    expect(normalizeInviteCode("ab23 4567")).toBe("AB23-4567");
  });

  it("refuses anything that is not eight base32 characters", () => {
    expect(normalizeInviteCode("ABCD-EFG")).toBeNull();
    expect(normalizeInviteCode("ABCD-EFG1")).toBeNull();
    expect(normalizeInviteCode("")).toBeNull();
    expect(normalizeInviteCode(null)).toBeNull();
  });
});

describe("sessionText", () => {
  const paired: SessionState = {
    ...WAITING,
    phase: "paired",
    person_id: "01P",
    role: "admin",
    node_id: "01N",
    label: "Linux PC · plant-pc",
  };

  it("names the role and the node when paired", () => {
    expect(sessionText(paired)).toEqual({
      title: "Paired as admin",
      detail: "This PC is the node “Linux PC · plant-pc” of the plant.",
    });
    expect(sessionText(WAITING)).toEqual({ title: "Waiting for the server", detail: null });
    expect(sessionText({ ...WAITING, phase: "pairing" }).title).toBe("Pairing…");
  });

  it("explains a refusal before a pairing error", () => {
    const refused = sessionText({
      ...WAITING,
      phase: "needs_invite",
      refused: "node_revoked",
      error: "invite_invalid",
    });
    expect(refused.title).toBe("Not paired");
    expect(refused.detail).toContain("revoked");
    expect(refused.detail).toContain("fresh key");
    expect(refusalText("unauthorized: person_removed")).toContain("person_removed");
    expect(refusalText(null)).toBeNull();
  });

  it("has words for every pairing error", () => {
    expect(errorText("invite_malformed")).toContain("XXXX-XXXX");
    expect(errorText("invite_invalid")).toContain("new one");
    expect(errorText("transport: connection refused")).toContain("reached");
    expect(errorText("not_authorized")).toContain("did not ask for a password");
    expect(errorText("not_authorized")).not.toBe(errorText("declined"));
    expect(errorText("something_else")).toContain("something_else");
    expect(errorText(null)).toBeNull();
    expect(sessionText({ ...WAITING, phase: "needs_invite" }).detail).toBeNull();
  });
});

describe("plant QR", () => {
  it("writes the lkup://connect text the phone parses", () => {
    expect(
      formatConnectQr({
        url: "https://192.168.1.118:8420",
        fingerprint: "sha256:weEZXMHq+kbq1Ey5+lMCoGs04lEJ7LbJxPBihKXV96c=",
        instance_id: "01M47QHGCYZ84RQ15ANZSVSH8N",
      }),
    ).toBe(
      "lkup://connect?url=https%3A%2F%2F192.168.1.118%3A8420&fp=sha256%3AweEZXMHq%2Bkbq1Ey5%2BlMCoGs04lEJ7LbJxPBihKXV96c%3D&id=01M47QHGCYZ84RQ15ANZSVSH8N",
    );
  });

  it("takes the first address the server lists, without the trailing slash", () => {
    const readout = {
      addresses: ["https://192.168.1.118:8420/", "https://127.0.0.1:8420/"],
      fingerprint: "sha256:abc=",
      instance_id: "01M47Q",
    };
    expect(plantQrOf(readout)).toEqual({
      url: "https://192.168.1.118:8420",
      fingerprint: "sha256:abc=",
      instance_id: "01M47Q",
    });
    expect(plantQrOf({ ...readout, addresses: [] })).toBeNull();
  });

  it("adds the invite after the identity, the phone step's QR (contracts §19)", () => {
    const qr = {
      url: "https://192.168.1.118:8420",
      fingerprint: "sha256:abc=",
      instance_id: "01M47Q",
    };
    const text = formatConnectQr(qr, "ABCD-EFGH");
    expect(text).toBe(`${formatConnectQr(qr)}&invite=ABCD-EFGH`);
    const params = new URL(text).searchParams;
    expect(params.get("invite")).toBe("ABCD-EFGH");
    expect(params.get("fp")).toBe("sha256:abc=");
  });

  it("draws an SVG", () => {
    const svg = qrSvg("lkup://connect?url=https%3A%2F%2F127.0.0.1%3A8420");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("viewBox");
  });
});
