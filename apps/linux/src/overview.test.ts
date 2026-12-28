import { beforeAll, describe, expect, it } from "vitest";
import { CHECKING, type HealthState } from "./health.ts";
import { activateLocale } from "./i18n.ts";
import type { ServiceState } from "./os-trust.ts";
import {
  addressesOf,
  backupView,
  canOpenWebApp,
  copyLine,
  copyWarning,
  journalText,
  problemsOf,
  setupCard,
  signedInText,
  stamp,
  stateLine,
  trustWarning,
  webAppCaption,
  webAppHelp,
} from "./overview.ts";
import { type SessionState, WAITING } from "./session.ts";
import type { ServerReadout } from "./setup-progress.ts";

// The words and rules of the Overview tab (contracts §129): the state line, the journal, the
// problems, the web-app section, the setup card, the addresses and the backups.

const FP = "sha256:weEZXMHq+kbq1Ey5+lMCoGs04lEJ7LbJxPBihKXV96c=";
const NOW = 1_791_300_000_000;

const OK: HealthState = {
  lamp: "green",
  reason: "ok",
  version: "0.18.0",
  instance_id: "01M47QHGCYZ84RQ15ANZSVSH8N",
  fingerprint: FP,
  pinned: FP,
  detail: null,
  checked_at: NOW,
  seq_high: 42,
  journal_exported_seq: 40,
  journal_exported_at: NOW - 12_000,
};

const PAIRED: SessionState = {
  ...WAITING,
  phase: "paired",
  person_id: "01P",
  role: "admin",
  node_id: "01N",
  label: "Linux PC · plant-pc",
};

const NEEDS_INVITE: SessionState = { ...WAITING, phase: "needs_invite" };

const READOUT: ServerReadout = {
  addresses: ["https://192.168.1.20:8420/", "https://127.0.0.1:8420/"],
  instance_id: OK.instance_id as string,
  fingerprint: FP,
  version: "0.18.0",
  snapshot_dir: "/var/lib/lkup/backups/snapshots",
  backups: {
    last_snapshot_at: NOW - 3_600_000,
    next_snapshot_at: null,
    target: "D:\\Backups\\lkup",
    last_copy_at: null,
    last_copy_error: null,
  },
  data_dir: "/var/lib/lkup",
};

beforeAll(async () => {
  await activateLocale("en");
});

describe("stateLine", () => {
  it("running: the version and the journal position", () => {
    expect(stateLine(OK)).toEqual({ title: "Running · v0.18.0 · #42", detail: null });
  });

  it("running without a journal position: the version alone", () => {
    expect(stateLine({ ...OK, seq_high: null })).toEqual({
      title: "Running · v0.18.0",
      detail: null,
    });
  });

  it("running without a version: a question mark", () => {
    expect(stateLine({ ...OK, version: null }).title).toBe("Running · v? · #42");
  });

  it("not green: the lamp's own title with its detail under it", () => {
    expect(stateLine(CHECKING)).toEqual({ title: "Checking the server…", detail: null });
    const silent: HealthState = { ...CHECKING, reason: "unreachable", checked_at: 1 };
    expect(stateLine(silent).title).toBe("Server: not answering");
    expect(stateLine(silent).detail).toContain("service is not running");
    const tls: HealthState = { ...OK, lamp: "red", reason: "tls", seq_high: null };
    expect(stateLine(tls).title).toBe("Server: certificate not trusted");
    expect(stateLine(tls).detail).toContain("pinned");
  });
});

describe("journalText", () => {
  it("exported: how far and how many seconds ago", () => {
    expect(journalText(OK, NOW)).toBe("Journal exported up to #40, 12 s ago");
  });

  it("counts the seconds from `now`, whole ones", () => {
    expect(journalText(OK, NOW + 1_500)).toBe("Journal exported up to #40, 13 s ago");
    expect(journalText(OK, NOW - 12_000)).toBe("Journal exported up to #40, 0 s ago");
  });

  it("a stamp ahead of `now` (clock skew) is 0 s ago", () => {
    expect(journalText(OK, NOW - 60_000)).toBe("Journal exported up to #40, 0 s ago");
  });

  it("never exported: how many operations wait", () => {
    const never: HealthState = { ...OK, journal_exported_at: null, journal_exported_seq: 30 };
    expect(journalText(never, NOW)).toBe("Journal not exported yet (12 ops waiting)");
    expect(journalText({ ...never, journal_exported_seq: 41 }, NOW)).toBe(
      "Journal not exported yet (1 op waiting)",
    );
  });

  it("never exported and nothing waiting: zero, never negative", () => {
    const never: HealthState = { ...OK, journal_exported_at: null, journal_exported_seq: 42 };
    expect(journalText(never, NOW)).toBe("Journal not exported yet (0 ops waiting)");
    expect(journalText({ ...never, journal_exported_seq: 50 }, NOW)).toBe(
      "Journal not exported yet (0 ops waiting)",
    );
  });

  it("exported with an unknown position: a question mark", () => {
    expect(journalText({ ...OK, journal_exported_seq: null }, NOW)).toBe(
      "Journal exported up to #?, 12 s ago",
    );
  });

  it("says nothing while the server has not said", () => {
    expect(journalText(CHECKING, NOW)).toBeNull();
    expect(journalText({ ...OK, journal_exported_at: null, seq_high: null }, NOW)).toBeNull();
    expect(
      journalText({ ...OK, journal_exported_at: null, journal_exported_seq: null }, NOW),
    ).toBeNull();
  });
});

describe("problemsOf", () => {
  it("a stopped or missing service shows its line", () => {
    const grey: HealthState = { ...CHECKING, reason: "unreachable" };
    expect(problemsOf("stopped", grey, PAIRED).service).toBe(true);
    expect(problemsOf("not_installed", grey, PAIRED).service).toBe(true);
  });

  it("a service that runs, starts, stops or is unknown shows no problem of its own", () => {
    const states: ServiceState[] = ["running", "starting", "stopping", "unknown"];
    for (const service of states) {
      expect(problemsOf(service, OK, PAIRED).service).toBe(false);
    }
  });

  it("the invite field shows for a green lamp and a session that needs an invite", () => {
    expect(problemsOf("running", OK, NEEDS_INVITE).invite).toBe(true);
    expect(problemsOf("running", OK, { ...WAITING, phase: "pairing" }).invite).toBe(true);
  });

  it("no invite field without the server, or when paired, or while the session is not known", () => {
    expect(problemsOf("running", CHECKING, NEEDS_INVITE).invite).toBe(false);
    expect(problemsOf("running", { ...OK, lamp: "red", reason: "tls" }, NEEDS_INVITE).invite).toBe(
      false,
    );
    expect(problemsOf("running", OK, PAIRED).invite).toBe(false);
    expect(problemsOf("running", OK, WAITING).invite).toBe(false);
  });

  it("the server's refusal has its own line while the invite field is not there to carry it", () => {
    const refused: SessionState = { ...NEEDS_INVITE, refused: "node_revoked" };
    expect(problemsOf("running", OK, refused).refusal).toBeNull();
    const down = problemsOf("stopped", CHECKING, refused);
    expect(down.refusal).toBe(
      "The server revoked this PC's access. Enter a new invite to pair again with a fresh key.",
    );
    expect(down.invite).toBe(false);
  });

  it("a server that is not the one this app was set up with shows the forget button", () => {
    for (const reason of ["tls", "instance_changed", "fingerprint_changed"] as const) {
      const red: HealthState = { ...OK, lamp: "red", reason };
      expect(problemsOf("running", red, PAIRED).forget).toBe(true);
      expect(problemsOf("running", red, NEEDS_INVITE).forget).toBe(true);
    }
    for (const reason of [
      "checking",
      "ok",
      "unreachable",
      "bad_response",
      "pin_mismatch",
    ] as const) {
      expect(problemsOf("running", { ...OK, reason }, PAIRED).forget).toBe(false);
    }
  });

  it("no refusal without one, and none once paired", () => {
    expect(problemsOf("stopped", CHECKING, NEEDS_INVITE).refusal).toBeNull();
    expect(problemsOf("running", OK, { ...PAIRED, refused: "unauthorized" }).refusal).toBeNull();
  });
});

describe("the web app", () => {
  it("the trust warning needs the system store to refuse a server that answers with the pinned CA", () => {
    expect(trustWarning(false, OK)).toBe(true);
    expect(trustWarning(true, OK)).toBe(false);
    expect(trustWarning(null, OK)).toBe(false);
    expect(trustWarning(false, { ...OK, pinned: null })).toBe(false);
    expect(trustWarning(false, { ...OK, lamp: "red", reason: "tls" })).toBe(false);
  });

  it("signed in as the administrator, with this PC's node", () => {
    expect(signedInText(PAIRED)).toBe(
      "Signed in as an administrator on this PC (Linux PC · plant-pc)",
    );
    expect(signedInText({ ...PAIRED, label: "" })).toBe("Signed in as an administrator on this PC");
  });

  it("not signed in without a session", () => {
    expect(signedInText(NEEDS_INVITE)).toBeNull();
    expect(signedInText(WAITING)).toBeNull();
    expect(signedInText({ ...WAITING, phase: "pairing" })).toBeNull();
  });

  it("the button works only while the server answers", () => {
    expect(canOpenWebApp(OK)).toBe(true);
    expect(canOpenWebApp(CHECKING)).toBe(false);
    expect(canOpenWebApp({ ...OK, lamp: "red", reason: "tls" })).toBe(false);
  });

  it("the help says whether the button signs in", () => {
    expect(webAppHelp(PAIRED)).toBe(
      "Opens the web app in your browser and signs you in as the administrator.",
    );
    expect(webAppHelp(NEEDS_INVITE)).toBe("Opens the web app in your browser, without signing in.");
  });

  it("the caption explains the plain page, only while not paired", () => {
    expect(webAppCaption(NEEDS_INVITE)).toBe(
      "Not signed in: connect this app as an administrator (above) to open it signed in.",
    );
    expect(webAppCaption(WAITING)).toBe(webAppCaption(NEEDS_INVITE));
    expect(webAppCaption(PAIRED)).toBeNull();
  });
});

describe("setupCard", () => {
  it("is not there before the Setup tab has reported", () => {
    expect(setupCard(null)).toBeNull();
  });

  it("is not there once the setup is finished", () => {
    expect(setupCard({ done: 8, total: 8, finished: true, firstIncomplete: null })).toBeNull();
  });

  it("continues the setup at the first open step", () => {
    expect(setupCard({ done: 3, total: 8, finished: false, firstIncomplete: "plant" })).toEqual({
      title: "Set up your plant",
      count: "3 of 8",
      percent: 38,
      next: "plant",
      action: "Continue setup",
    });
  });

  it("starts it when nothing is done", () => {
    const card = setupCard({ done: 0, total: 8, finished: false, firstIncomplete: "server" });
    expect(card?.action).toBe("Start setup");
    expect(card?.percent).toBe(0);
  });

  it("shows the card with a full bar while only the finishing is open", () => {
    const card = setupCard({ done: 8, total: 8, finished: false, firstIncomplete: null });
    expect(card?.percent).toBe(100);
    expect(card?.next).toBeNull();
  });
});

describe("addressesOf", () => {
  it("paired: the server's own list", () => {
    expect(addressesOf(READOUT, true, 8420)).toEqual({ values: READOUT.addresses, note: null });
  });

  it("paired while the readout is not there: no rows", () => {
    expect(addressesOf(null, true, 8420)).toEqual({ values: [], note: null });
  });

  it("not paired: this PC's address from the port, and why the others are missing", () => {
    expect(addressesOf(null, false, 8421)).toEqual({
      values: ["https://127.0.0.1:8421/"],
      note: "The addresses on the plant network need an administrator session.",
    });
  });

  it("not paired and the port not known yet: nothing", () => {
    expect(addressesOf(null, false, null)).toEqual({ values: [], note: null });
  });
});

describe("backupView", () => {
  it("is not there while the server's readout is not", () => {
    expect(backupView(null)).toBeNull();
  });

  it("names the newest snapshot; the folder of the copies is the folder pane's own line", () => {
    expect(backupView(READOUT)).toEqual({
      hasSnapshot: true,
      snapshot: `The newest snapshot is from ${stamp(NOW - 3_600_000)}`,
    });
  });

  it("no backup yet", () => {
    const view = backupView({
      ...READOUT,
      backups: {
        ...(READOUT.backups as NonNullable<ServerReadout["backups"]>),
        last_snapshot_at: null,
        target: null,
      },
    });
    expect(view).toEqual({ hasSnapshot: false, snapshot: "No backup yet" });
  });

  it("the copy line: when the last copy was, or why it failed (the Mac's amber warning)", () => {
    const backups = READOUT.backups as NonNullable<ServerReadout["backups"]>;
    expect(copyLine({ ...backups, last_copy_at: NOW - 60_000 })).toEqual({
      tone: "run",
      text: `Last copy ${stamp(NOW - 60_000)}`,
    });
    expect(
      copyLine({
        ...backups,
        last_copy_at: NOW - 60_000,
        last_copy_error: "ENOENT: no such folder",
      }),
    ).toEqual({ tone: "warn", text: "The last copy failed: ENOENT: no such folder" });
    expect(copyLine({ ...backups, target: null, last_copy_error: "stale" })).toBeNull();
    expect(copyLine(null)).toBeNull();
  });

  it("the copy warning sits among the problems only while a copy fails", () => {
    expect(copyWarning(null)).toBeNull();
    expect(copyWarning(READOUT)).toBeNull();
    const backups = READOUT.backups as NonNullable<ServerReadout["backups"]>;
    expect(copyWarning({ ...READOUT, backups: { ...backups, last_copy_error: "EACCES" } })).toBe(
      "The last copy failed: EACCES",
    );
    expect(
      copyWarning({ ...READOUT, backups: { ...backups, target: null, last_copy_error: "EACCES" } }),
    ).toBeNull();
  });

  it("a server that reports no backups: the same as none", () => {
    const view = backupView({ ...READOUT, backups: null });
    expect(view?.hasSnapshot).toBe(false);
    expect(view?.snapshot).toBe("No backup yet");
  });
});

describe("stamp", () => {
  it("is the PC's own date and time format", () => {
    expect(stamp(NOW)).toBe(new Date(NOW).toLocaleString());
  });
});
