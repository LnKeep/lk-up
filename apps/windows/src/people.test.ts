import { beforeAll, describe, expect, it } from "vitest";
import { activateLocale } from "./i18n.ts";
import {
  canAddPerson,
  canRevoke,
  DEFAULT_ROLE,
  inviteInstructions,
  inviteStamp,
  MAX_NAME_LENGTH,
  nodeKindLabel,
  nodeName,
  nodeStatus,
  peopleErrorText,
  RELATIVE_DAYS,
  ROLES,
  relativeTime,
  roleLabel,
} from "./people.ts";
import type { AdminNode } from "./setup-progress.ts";

// The words and rules of the People tab (contracts §129): the roles, the devices' names and states,
// who may be revoked, the invite sentence, the phrase of every rejection.

beforeAll(async () => {
  await activateLocale("en");
});

const NOW = Date.UTC(2026, 9, 6, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const OWN = "01M47QHGCYZ84RQ15ANZSVSH8N";

function node(over: Partial<AdminNode> = {}): AdminNode {
  return {
    node_id: "01M5000000000000000000PHON",
    kind: "phone",
    label: "iPhone",
    created_at: NOW - 3 * DAY,
    last_seen_at: null,
    revoked_at: null,
    forgotten_at: null,
    ...over,
  };
}

describe("roles", () => {
  it("lists operator, technician, manager, admin, in that order", () => {
    expect(ROLES).toEqual(["operator", "technician", "manager", "admin"]);
  });

  it("starts the picker on technician", () => {
    expect(DEFAULT_ROLE).toBe("technician");
    expect(ROLES).toContain(DEFAULT_ROLE);
  });

  it("roleLabel names every role", () => {
    expect(ROLES.map(roleLabel)).toEqual(["Operator", "Technician", "Manager", "Admin"]);
  });

  it("roleLabel says there is no role for a person without a membership", () => {
    expect(roleLabel(null)).toBe("No role");
  });

  it("roleLabel shows a role this app does not know as the server wrote it", () => {
    expect(roleLabel("auditor")).toBe("auditor");
  });
});

describe("nodeKindLabel", () => {
  it("names the kinds of device", () => {
    expect(nodeKindLabel("phone")).toBe("Phone");
    expect(nodeKindLabel("browser")).toBe("Browser");
    expect(nodeKindLabel("station")).toBe("Station");
    expect(nodeKindLabel("server")).toBe("Server");
  });

  it("calls a kind it does not know a device", () => {
    expect(nodeKindLabel("toaster")).toBe("Device");
  });
});

describe("nodeName", () => {
  it("is the device's label", () => {
    expect(nodeName(node({ label: "  Windows PC · Omnibook " }))).toBe("Windows PC · Omnibook");
  });

  it("is the tail of the node id without a label", () => {
    expect(nodeName(node({ label: null, node_id: OWN }))).toBe("…NZSVSH8N");
    expect(nodeName(node({ label: "   ", node_id: OWN }))).toBe("…NZSVSH8N");
  });

  it("keeps a short id whole", () => {
    expect(nodeName(node({ label: null, node_id: "N1" }))).toBe("N1");
  });
});

describe("relativeTime", () => {
  it("says just now under a minute, also for a stamp ahead of the clock", () => {
    expect(relativeTime(NOW, NOW)).toBe("just now");
    expect(relativeTime(NOW - (MINUTE - 1), NOW)).toBe("just now");
    expect(relativeTime(NOW + 5 * MINUTE, NOW)).toBe("just now");
  });

  it("counts minutes, singular and plural", () => {
    expect(relativeTime(NOW - MINUTE, NOW)).toBe("1 minute ago");
    expect(relativeTime(NOW - 5 * MINUTE, NOW)).toBe("5 minutes ago");
    expect(relativeTime(NOW - (HOUR - 1), NOW)).toBe("59 minutes ago");
  });

  it("counts hours, singular and plural", () => {
    expect(relativeTime(NOW - HOUR, NOW)).toBe("1 hour ago");
    expect(relativeTime(NOW - 3 * HOUR - 20 * MINUTE, NOW)).toBe("3 hours ago");
    expect(relativeTime(NOW - (DAY - 1), NOW)).toBe("23 hours ago");
  });

  it("counts days, singular and plural", () => {
    expect(relativeTime(NOW - DAY, NOW)).toBe("1 day ago");
    expect(relativeTime(NOW - 4 * DAY, NOW)).toBe("4 days ago");
    expect(relativeTime(NOW - (RELATIVE_DAYS * DAY - 1), NOW)).toBe("6 days ago");
  });

  it("is a date from a week on", () => {
    // Noon UTC: the day is the 28th or, east of UTC+11, the 29th.
    expect(relativeTime(NOW - 8 * DAY, NOW)).toMatch(/^Sep 2[89], 2026$/);
    expect(relativeTime(NOW - RELATIVE_DAYS * DAY, NOW)).toMatch(/^Sep (29|30), 2026$/);
  });
});

describe("nodeStatus", () => {
  it("this PC: a lit green line", () => {
    expect(nodeStatus(node({ node_id: OWN, kind: "station" }), OWN, NOW)).toEqual({
      kind: "own",
      tone: "run",
      lit: true,
      text: "This PC",
    });
  });

  it("revoked: a lit red line", () => {
    expect(
      nodeStatus(node({ revoked_at: NOW - DAY, last_seen_at: NOW - 2 * DAY }), OWN, NOW),
    ).toEqual({
      kind: "revoked",
      tone: "stop",
      lit: true,
      text: "Revoked",
    });
  });

  it("forgotten counts as revoked", () => {
    expect(nodeStatus(node({ forgotten_at: NOW - HOUR }), OWN, NOW).kind).toBe("revoked");
  });

  it("this PC revoked says revoked, not this PC", () => {
    expect(nodeStatus(node({ node_id: OWN, revoked_at: NOW - HOUR }), OWN, NOW).kind).toBe(
      "revoked",
    );
  });

  it("seen: a lit green line with how long ago", () => {
    expect(nodeStatus(node({ last_seen_at: NOW - 5 * MINUTE }), OWN, NOW)).toEqual({
      kind: "seen",
      tone: "run",
      lit: true,
      text: "Seen 5 minutes ago",
    });
    expect(nodeStatus(node({ last_seen_at: NOW - 10 * 1000 }), OWN, NOW).text).toBe(
      "Seen just now",
    );
  });

  it("never seen: a dim amber line", () => {
    expect(nodeStatus(node({ last_seen_at: null }), OWN, NOW)).toEqual({
      kind: "never",
      tone: "warn",
      lit: false,
      text: "Never seen",
    });
  });

  it("without a session of its own no node is this PC", () => {
    expect(nodeStatus(node({ node_id: OWN, last_seen_at: NOW - MINUTE }), null, NOW).kind).toBe(
      "seen",
    );
  });
});

describe("canRevoke", () => {
  it("is true for a device that still gets in", () => {
    expect(canRevoke(node(), OWN)).toBe(true);
    expect(canRevoke(node({ last_seen_at: NOW - HOUR }), OWN)).toBe(true);
  });

  it("is false for a revoked or a forgotten device", () => {
    expect(canRevoke(node({ revoked_at: NOW - DAY }), OWN)).toBe(false);
    expect(canRevoke(node({ forgotten_at: NOW - DAY }), OWN)).toBe(false);
  });

  it("is false for the PC the assistant runs on", () => {
    expect(canRevoke(node({ node_id: OWN, kind: "station" }), OWN)).toBe(false);
  });

  it("is true for every device while this PC has no node", () => {
    expect(canRevoke(node({ node_id: OWN }), null)).toBe(true);
  });
});

describe("canAddPerson", () => {
  it("needs a name once trimmed", () => {
    expect(canAddPerson("")).toBe(false);
    expect(canAddPerson("   ")).toBe(false);
    expect(canAddPerson("Ana")).toBe(true);
    expect(canAddPerson("  Ana Ruiz  ")).toBe(true);
  });

  it("takes up to 200 characters, no more", () => {
    expect(canAddPerson("a".repeat(MAX_NAME_LENGTH))).toBe(true);
    expect(canAddPerson(`  ${"a".repeat(MAX_NAME_LENGTH)}  `)).toBe(true);
    expect(canAddPerson("a".repeat(MAX_NAME_LENGTH + 1))).toBe(false);
  });
});

describe("the invite", () => {
  it("inviteStamp writes the day and the time", () => {
    // Noon UTC on the 7th: the 6th to the 8th wherever the test runs, any hour.
    expect(inviteStamp(Date.UTC(2026, 9, 7, 12, 0, 0))).toMatch(
      /^Oct [678], \d{1,2}:\d{2}\s?[AP]M$/,
    );
  });

  it("inviteInstructions is the Mac's sentence with the expiry", () => {
    expect(inviteInstructions("Oct 7, 10:00 AM")).toBe(
      "One person, one use. On the phone: Connect (scan the QR or type the address), then Sign in with this code. Valid until Oct 7, 10:00 AM",
    );
  });
});

describe("peopleErrorText", () => {
  it("a device that is gone", () => {
    expect(peopleErrorText("node_not_found")).toBe(
      "That device is already gone from the server. Refresh the list.",
    );
  });

  it("a person that is gone", () => {
    expect(peopleErrorText("person_not_found")).toBe(
      "That person is gone from the server. Refresh the list and try again.",
    );
  });

  it("a name or role the server did not accept", () => {
    expect(peopleErrorText("invalid")).toBe(
      "The server did not accept that name or role. Check them and try again.",
    );
  });

  it("not allowed", () => {
    expect(peopleErrorText("forbidden")).toBe(
      "Only an administrator can add people, issue invites or revoke devices.",
    );
  });

  it("not paired points to the Overview tab", () => {
    expect(peopleErrorText("not paired")).toBe(
      "Pair this PC with the server first: enter an invite on the Overview tab.",
    );
  });

  it("a code with a reason is told by its name", () => {
    expect(peopleErrorText("node_not_found: N1")).toBe(
      "That device is already gone from the server. Refresh the list.",
    );
  });

  it("the rest are the Setup steps' phrases", () => {
    expect(peopleErrorText("transport: connection refused")).toBe(
      "The server could not be reached. Check the lamp and try again.",
    );
    expect(peopleErrorText("restoring")).toBe(
      "The server is restoring a backup. Try again in a minute.",
    );
    expect(peopleErrorText("surprise")).toBe("The server answered with an error (surprise).");
  });
});
