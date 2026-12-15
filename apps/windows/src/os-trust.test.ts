import { beforeAll, describe, expect, it } from "vitest";
import { CHECKING, type HealthState, type Lamp } from "./health.ts";
import { activateLocale } from "./i18n.ts";
import {
  certificateStatus,
  exitCodeText,
  JUST_BOOTED_S,
  justBooted,
  justBootedForMs,
  parsePort,
  pinMatchesHealth,
  portProblem,
  portProblemText,
  type ServiceState,
  type StartOutcome,
  type StartReport,
  serviceText,
  startOutcomeText,
  type TrustOutcome,
  type TrustReport,
  trustOutcomeText,
} from "./os-trust.ts";

// The words for the OS trust store, the Windows service and the port (contracts §129, W4).

const FP = "sha256:weEZXMHq+kbq1Ey5+lMCoGs04lEJ7LbJxPBihKXV96c=";
const OTHER_FP = "sha256:0000000000000000000000000000000000000000000=";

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

describe("pinMatchesHealth", () => {
  it("is true for a green lamp whose server names the pinned CA", () => {
    expect(pinMatchesHealth(OK)).toBe(true);
  });

  it("is false while nothing is pinned, the server is silent or another CA is named", () => {
    expect(pinMatchesHealth({ ...OK, pinned: null })).toBe(false);
    expect(pinMatchesHealth({ ...OK, fingerprint: null })).toBe(false);
    expect(pinMatchesHealth({ ...OK, fingerprint: OTHER_FP })).toBe(false);
    expect(pinMatchesHealth(CHECKING)).toBe(false);
    // Both null is not a match: nothing is pinned.
    expect(pinMatchesHealth({ ...CHECKING, lamp: "green" })).toBe(false);
  });

  it("is false when the lamp is not green, even with equal fingerprints", () => {
    expect(pinMatchesHealth({ ...OK, lamp: "grey", reason: "unreachable" })).toBe(false);
    expect(pinMatchesHealth({ ...OK, lamp: "red", reason: "tls" })).toBe(false);
  });
});

describe("certificateStatus", () => {
  it("trusted: Windows accepts the server, a lit green line and no button", () => {
    expect(certificateStatus(true, OK)).toEqual({
      tone: "run",
      lit: true,
      title:
        "Trusted: Windows accepts the server's certificate, so the browsers on this PC will not warn.",
      detail: null,
      canTrust: false,
    });
  });

  it("not trusted with matching fingerprints: a warning with the button", () => {
    const status = certificateStatus(false, OK);
    expect(status.tone).toBe("warn");
    expect(status.lit).toBe(true);
    expect(status.title).toBe(
      "Not trusted yet: the browsers on this PC will warn about the server's certificate.",
    );
    expect(status.detail).toContain("installer normally adds");
    expect(status.detail).toContain("one Windows prompt");
    expect(status.canTrust).toBe(true);
  });

  it("not trusted but the fingerprints differ: the red warning and no button", () => {
    const status = certificateStatus(false, { ...OK, fingerprint: OTHER_FP });
    expect(status.tone).toBe("stop");
    expect(status.title).toBe(
      "The certificate the server hands out does not match its fingerprint. Do not trust it; nothing was installed.",
    );
    expect(status.canTrust).toBe(false);
  });

  it("not trusted without a pin or without a green lamp: no button, nothing to compare", () => {
    for (const health of [
      { ...OK, pinned: null },
      { ...OK, lamp: "grey" as Lamp, reason: "unreachable" as const },
      { ...OK, fingerprint: null },
    ]) {
      const status = certificateStatus(false, health);
      expect(status.tone).toBe("warn");
      expect(status.canTrust).toBe(false);
      expect(status.detail).toContain("pinned");
    }
  });

  it("not checked: the server does not answer, an unlit amber line and no button", () => {
    expect(certificateStatus(null, CHECKING)).toEqual({
      tone: "warn",
      lit: false,
      title: "Not checked: the server does not answer, so the certificate cannot be tested.",
      detail: null,
      canTrust: false,
    });
    // Whatever the lamp says, a missing answer is a missing answer.
    expect(certificateStatus(null, OK).canTrust).toBe(false);
  });
});

describe("trustOutcomeText", () => {
  function report(outcome: TrustOutcome, over: Partial<TrustReport> = {}): TrustReport {
    return { outcome, trusted_in_os: null, exit_code: null, ...over };
  }

  const outcomes: TrustOutcome[] = [
    "trusted",
    "not_trusted_yet",
    "added_unchecked",
    "declined",
    "failed",
    "timed_out",
    "mismatch",
    "not_pinned",
    "unreachable",
    "write_failed",
  ];

  it("trusted is done", () => {
    expect(trustOutcomeText(report("trusted", { trusted_in_os: true }))).toEqual({
      tone: "ok",
      text: "Done: this PC's browsers now trust the server's certificate.",
    });
  });

  it("declined is calm: the person said No, nothing changed", () => {
    expect(trustOutcomeText(report("declined"))).toEqual({
      tone: "calm",
      text: "Not trusted yet, nothing changed. The Windows prompt was declined.",
    });
  });

  it("added but not accepted yet is an error that says it was added", () => {
    const text = trustOutcomeText(
      report("not_trusted_yet", { trusted_in_os: false, exit_code: 0 }),
    );
    expect(text.tone).toBe("error");
    expect(text.text).toContain("was added, but Windows still does not accept");
  });

  it("added but the server went silent is calm", () => {
    const text = trustOutcomeText(report("added_unchecked"));
    expect(text.tone).toBe("calm");
    expect(text.text).toContain("could not be tested again");
  });

  it("failed names the exit code, decimal or hex, when there is one", () => {
    expect(trustOutcomeText(report("failed")).text).toBe("Windows could not add the certificate.");
    expect(trustOutcomeText(report("failed", { exit_code: 5 })).text).toBe(
      "Windows could not add the certificate (code 5).",
    );
    expect(trustOutcomeText(report("failed", { exit_code: -2147024891 }))).toEqual({
      tone: "error",
      text: "Windows could not add the certificate (code 0x80070005).",
    });
  });

  it("timed out, mismatch, not pinned, unreachable and write failed are errors with their own words", () => {
    expect(trustOutcomeText(report("timed_out")).text).toContain("did not finish");
    expect(trustOutcomeText(report("mismatch"))).toEqual({
      tone: "error",
      text: "The certificate the server hands out is not the one this assistant pinned. Nothing was added.",
    });
    expect(trustOutcomeText(report("not_pinned")).text).toContain("has not pinned");
    expect(trustOutcomeText(report("unreachable")).text).toContain("did not answer");
    expect(trustOutcomeText(report("write_failed")).text).toContain("could not be saved");
    for (const outcome of [
      "timed_out",
      "mismatch",
      "not_pinned",
      "unreachable",
      "write_failed",
    ] as const) {
      expect(trustOutcomeText(report(outcome)).tone).toBe("error");
    }
  });

  it("every outcome has its own phrase", () => {
    const texts = outcomes.map((outcome) => trustOutcomeText(report(outcome)).text);
    expect(new Set(texts).size).toBe(outcomes.length);
    for (const text of texts) expect(text).not.toBe("");
  });
});

describe("serviceText", () => {
  it("running with a green lamp is running", () => {
    expect(serviceText("running", "green")).toEqual({
      tone: "run",
      lit: true,
      title: "Service “lkup”: running",
      detail: null,
      canStart: false,
    });
  });

  it("running with a grey lamp is still starting", () => {
    const text = serviceText("running", "grey");
    expect(text.tone).toBe("warn");
    expect(text.title).toBe("Service “lkup”: starting…");
    expect(text.detail).toContain("has not answered yet");
    expect(text.canStart).toBe(false);
  });

  it("running with a red lamp is running: the lamp's own text explains the rest", () => {
    const text = serviceText("running", "red");
    expect(text.tone).toBe("run");
    expect(text.title).toBe("Service “lkup”: running");
    expect(text.detail).toBeNull();
    expect(text.canStart).toBe(false);
  });

  it("starting and stopping are amber, without a button", () => {
    expect(serviceText("starting", "grey")).toMatchObject({
      tone: "warn",
      title: "Service “lkup”: starting…",
      canStart: false,
    });
    expect(serviceText("stopping", "green")).toMatchObject({
      tone: "warn",
      title: "Service “lkup”: stopping…",
      canStart: false,
    });
  });

  it("stopped can be started, with one prompt", () => {
    expect(serviceText("stopped", "grey")).toEqual({
      tone: "stop",
      lit: true,
      title: "Service “lkup”: stopped",
      detail: "Windows asks for permission once.",
      canStart: true,
    });
  });

  it("stopped right after Windows starts says the server is about to start, and keeps the button", () => {
    const text = serviceText("stopped", "grey", true);
    expect(text).toEqual({
      tone: "stop",
      lit: true,
      title: "Service “lkup”: stopped",
      detail:
        "Windows started a moment ago. The server starts with Windows and is usually up within a minute; this window checks again by itself.",
      canStart: true,
    });
    // Without the flag, as before.
    expect(serviceText("stopped", "grey", false)).toEqual(serviceText("stopped", "grey"));
  });

  it("only a stopped service reads differently just after boot", () => {
    const states: ServiceState[] = ["running", "starting", "stopping", "not_installed", "unknown"];
    const lamps: Lamp[] = ["green", "grey", "red"];
    for (const state of states) {
      for (const lamp of lamps) {
        expect(serviceText(state, lamp, true)).toEqual(serviceText(state, lamp, false));
      }
    }
  });

  it("not installed points to the installer and offers no button", () => {
    expect(serviceText("not_installed", "grey")).toEqual({
      tone: "stop",
      lit: true,
      title: "Service “lkup”: not installed",
      detail: "Run the LineKeeper Up installer again.",
      canStart: false,
    });
  });

  it("unknown says so, unlit", () => {
    expect(serviceText("unknown", "grey")).toEqual({
      tone: "warn",
      lit: false,
      title: "Service “lkup”: state unknown",
      detail: null,
      canStart: false,
    });
  });

  it("the Start button is offered for a stopped service only, whatever the lamp", () => {
    const states: ServiceState[] = [
      "running",
      "starting",
      "stopping",
      "stopped",
      "not_installed",
      "unknown",
    ];
    const lamps: Lamp[] = ["green", "grey", "red"];
    for (const state of states) {
      for (const lamp of lamps) {
        expect(serviceText(state, lamp).canStart).toBe(state === "stopped");
      }
    }
  });
});

describe("just after boot", () => {
  it("the first three minutes count, 179 s still, 180 s no longer", () => {
    expect(justBooted(0)).toBe(true);
    expect(justBooted(37)).toBe(true);
    expect(justBooted(179)).toBe(true);
    expect(justBooted(180)).toBe(false);
    expect(justBooted(86_400)).toBe(false);
    expect(JUST_BOOTED_S).toBe(180);
  });

  it("an uptime that is not known, or nonsense, does not count", () => {
    expect(justBooted(null)).toBe(false);
    expect(justBooted(-1)).toBe(false);
  });

  it("says how long the window of the first minutes still lasts", () => {
    expect(justBootedForMs(0)).toBe(180_000);
    expect(justBootedForMs(37)).toBe(143_000);
    expect(justBootedForMs(179)).toBe(1_000);
    expect(justBootedForMs(180)).toBe(0);
    expect(justBootedForMs(null)).toBe(0);
  });
});

describe("startOutcomeText", () => {
  function report(outcome: StartOutcome, over: Partial<StartReport> = {}): StartReport {
    return { outcome, exit_code: null, service: "unknown", ...over };
  }

  it("started waits for the server", () => {
    expect(startOutcomeText(report("started", { service: "starting" }))).toEqual({
      tone: "ok",
      text: "Start requested; waiting for the server…",
    });
  });

  it("already running and declined are calm", () => {
    expect(startOutcomeText(report("already_running", { service: "running" }))).toEqual({
      tone: "calm",
      text: "The service is already running.",
    });
    expect(startOutcomeText(report("declined", { service: "stopped" }))).toEqual({
      tone: "calm",
      text: "Not started, nothing changed. The Windows prompt was declined.",
    });
  });

  it("not installed and timed out are errors", () => {
    expect(startOutcomeText(report("not_installed", { service: "not_installed" }))).toEqual({
      tone: "error",
      text: "The service “lkup” is not installed. Run the LineKeeper Up installer again.",
    });
    const timedOut = startOutcomeText(report("timed_out", { service: "starting" }));
    expect(timedOut.tone).toBe("error");
    expect(timedOut.text).toContain("did not report running in time");
  });

  it("failed names the exit code when there is one", () => {
    expect(startOutcomeText(report("failed"))).toEqual({
      tone: "error",
      text: "Windows could not start the service.",
    });
    expect(startOutcomeText(report("failed", { exit_code: 1053 }))).toEqual({
      tone: "error",
      text: "Windows could not start the service (code 1053).",
    });
    expect(startOutcomeText(report("failed", { exit_code: -2146233088 })).text).toBe(
      "Windows could not start the service (code 0x80131500).",
    );
  });
});

describe("exitCodeText", () => {
  it("keeps small codes in decimal and writes an HRESULT in hex", () => {
    expect(exitCodeText(0)).toBe("0");
    expect(exitCodeText(1223)).toBe("1223");
    expect(exitCodeText(65535)).toBe("65535");
    expect(exitCodeText(65536)).toBe("0x10000");
    expect(exitCodeText(-2147024891)).toBe("0x80070005");
    expect(exitCodeText(3221225781)).toBe("0xC0000135");
  });
});

describe("the port", () => {
  it("portProblem names what is wrong with the text", () => {
    expect(portProblem("")).toBe("empty");
    expect(portProblem("   ")).toBe("empty");
    expect(portProblem("84x0")).toBe("not_a_number");
    expect(portProblem("84.2")).toBe("not_a_number");
    expect(portProblem("-1")).toBe("not_a_number");
    expect(portProblem("+8420")).toBe("not_a_number");
    expect(portProblem("0x20")).toBe("not_a_number");
    expect(portProblem("0")).toBe("out_of_range");
    expect(portProblem("65536")).toBe("out_of_range");
    expect(portProblem("99999999999999999999")).toBe("out_of_range");
    expect(portProblem("1")).toBeNull();
    expect(portProblem("8420")).toBeNull();
    expect(portProblem(" 8420 ")).toBeNull();
    expect(portProblem("65535")).toBeNull();
  });

  it("parsePort gives a whole port from 1 to 65535, else null", () => {
    expect(parsePort("8420")).toBe(8420);
    expect(parsePort(" 443 ")).toBe(443);
    expect(parsePort("08420")).toBe(8420);
    expect(parsePort("1")).toBe(1);
    expect(parsePort("65535")).toBe(65535);
    expect(parsePort("0")).toBeNull();
    expect(parsePort("65536")).toBeNull();
    expect(parsePort("")).toBeNull();
    expect(parsePort("84.2")).toBeNull();
    expect(parsePort("abc")).toBeNull();
  });

  it("portProblemText has words for every problem", () => {
    expect(portProblemText("empty")).toBe("Enter the port the service listens on.");
    expect(portProblemText("not_a_number")).toBe("The port is a whole number: digits only.");
    expect(portProblemText("out_of_range")).toBe("The port must be from 1 to 65535.");
  });
});
