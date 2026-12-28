import { beforeAll, describe, expect, it } from "vitest";
import {
  CHECKING,
  canForgetServer,
  type HealthReason,
  type HealthState,
  shortId,
  statusText,
  trustText,
} from "./health.ts";
import { activateLocale } from "./i18n.ts";

// The words for every lamp state the Rust shell can send (contracts §129, W1 and W2a).

const FP = "sha256:weEZXMHq+kbq1Ey5+lMCoGs04lEJ7LbJxPBihKXV96c=";

const OK: HealthState = {
  lamp: "green",
  reason: "ok",
  version: "0.18.0",
  instance_id: "01M47QHGCYZ84RQ15ANZSVSH8N",
  fingerprint: FP,
  pinned: FP,
  detail: null,
  checked_at: 1_791_300_000_000,
  seq_high: 42,
  journal_exported_seq: 40,
  journal_exported_at: 1_791_299_990_000,
};

beforeAll(async () => {
  await activateLocale("en");
});

describe("statusText", () => {
  it("says checking before the first answer", () => {
    expect(statusText(CHECKING)).toEqual({ title: "Checking the server…", detail: null });
  });

  it("names the version and the instance of a running server", () => {
    expect(statusText(OK)).toEqual({
      title: "Server: running",
      detail: "LineKeeper Up 0.18.0 · instance 01M47QHG",
    });
  });

  it("has a title and a detail for every failure", () => {
    const other: HealthState = {
      ...OK,
      lamp: "red",
      reason: "instance_changed",
      instance_id: "01OTHERXX",
    };
    const failures: HealthState[] = [
      { ...CHECKING, reason: "unreachable", checked_at: 1 },
      { ...CHECKING, lamp: "red", reason: "tls", detail: "UnknownIssuer", checked_at: 1 },
      other,
      { ...CHECKING, reason: "bad_response", checked_at: 1 },
      { ...OK, lamp: "red", reason: "pin_mismatch", pinned: null },
      { ...OK, lamp: "red", reason: "fingerprint_changed", pinned: "sha256:old" },
    ];
    for (const state of failures) {
      const text = statusText(state);
      expect(text.title.startsWith("Server: ")).toBe(true);
      expect(text.detail).toBeTruthy();
    }
    expect(statusText(other).detail).toContain("01OTHERX");
  });

  it("points at the button when the server is not the one the app was set up with", () => {
    const base = { ...OK, lamp: "red" as const };
    const changed: HealthState[] = [
      { ...base, reason: "tls", detail: "UnknownIssuer" },
      { ...base, reason: "instance_changed", instance_id: "01OTHERXX" },
      { ...base, reason: "fingerprint_changed", pinned: "sha256:old" },
    ];
    for (const state of changed) {
      const detail = statusText(state).detail ?? "";
      expect(detail).toContain("Forget this server…");
      expect(detail).toContain("reinstalled LineKeeper Up on this PC on purpose");
      // The hand-made way out (deleting a file) is gone.
      expect(detail).not.toContain("trust.json");
      expect(detail).not.toContain(".config/linekeeper-up");
    }
    // The other states do not mention it: there is nothing to forget.
    for (const reason of [
      "checking",
      "unreachable",
      "bad_response",
      "pin_mismatch",
      "ok",
    ] as const) {
      expect(statusText({ ...OK, reason }).detail ?? "").not.toContain("Forget this server");
    }
  });

  it("offers the button in exactly those three states", () => {
    const reasons: HealthReason[] = [
      "checking",
      "ok",
      "unreachable",
      "tls",
      "instance_changed",
      "bad_response",
      "pin_mismatch",
      "fingerprint_changed",
    ];
    const offered = reasons.filter((reason) => canForgetServer({ reason }));
    expect(offered).toEqual(["tls", "instance_changed", "fingerprint_changed"]);
    expect(canForgetServer(CHECKING)).toBe(false);
    const red: HealthState = { ...OK, lamp: "red", reason: "tls" };
    expect(canForgetServer(red)).toBe(true);
  });

  it("shortId shows eight characters or a question mark", () => {
    expect(shortId(OK.instance_id)).toBe("01M47QHG");
    expect(shortId(null)).toBe("?");
  });
});

describe("trustText", () => {
  it("waits while nothing is pinned", () => {
    expect(trustText(CHECKING)).toMatchObject({ tone: "pending", fingerprint: null });
    const seen = trustText({ ...CHECKING, fingerprint: FP });
    expect(seen).toMatchObject({ tone: "pending", fingerprint: FP, observed: null });
  });

  it("refuses to pin a certificate that disagrees with its fingerprint", () => {
    const text = trustText({ ...OK, lamp: "red", reason: "pin_mismatch", pinned: null });
    expect(text.tone).toBe("mismatch");
    expect(text.fingerprint).toBe(FP);
    expect(text.observed).toBeNull();
  });

  it("shows the pin and, when the server differs, both fingerprints", () => {
    expect(trustText(OK)).toMatchObject({ tone: "pinned", fingerprint: FP, observed: null });
    const changed = trustText({
      ...OK,
      lamp: "red",
      reason: "fingerprint_changed",
      fingerprint: "sha256:new",
    });
    expect(changed).toMatchObject({ tone: "mismatch", fingerprint: FP, observed: "sha256:new" });
    // The server is down: the pin still shows, nothing to compare with.
    const down = trustText({ ...OK, lamp: "grey", reason: "unreachable", fingerprint: null });
    expect(down).toMatchObject({ tone: "pinned", fingerprint: FP, observed: null });
  });
});
