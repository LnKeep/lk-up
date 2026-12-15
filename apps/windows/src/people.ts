import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import type { Tone } from "./os-trust.ts";
import { type AdminNode, setupErrorText } from "./setup-progress.ts";

// The words and rules of the People tab (contracts §129; the Mac's PeopleView.swift): the roles, how
// a device is named and in what state it is, who may be revoked, and the phrase of every rejection.
// Pure functions, so every outcome has a phrase and a test; the tab only draws what they say.

/** The roles a person can be added with, in the order the picker lists them (`ROLES` of `@lkup/schema`). */
export const ROLES = ["operator", "technician", "manager", "admin"] as const;

export type Role = (typeof ROLES)[number];

/** The role the picker starts on (the Mac's Add-a-person sheet). */
export const DEFAULT_ROLE: Role = "technician";

/** The server's name column holds 200 characters. */
export const MAX_NAME_LENGTH = 200;

/** What `revoke_node` returns: the node and the stamp the server put on it. */
export interface RevokeResponse {
  node_id: string;
  /** Unix ms. */
  revoked_at: number;
}

/** The role in words; "No role" for a person without a membership, a role this app does not know as it is. */
export function roleLabel(role: string | null): string {
  switch (role) {
    case "operator":
      return t`Operator`;
    case "technician":
      return t`Technician`;
    case "manager":
      return t`Manager`;
    case "admin":
      return t`Admin`;
    case null:
      return t`No role`;
    default:
      return role;
  }
}

/** What kind of device a node is (the Mac shows an icon for it). */
export function nodeKindLabel(kind: string): string {
  switch (kind) {
    case "phone":
      return t`Phone`;
    case "browser":
      return t`Browser`;
    case "station":
      return t`Station`;
    case "server":
      return t`Server`;
    default:
      return t`Device`;
  }
}

/** The device's own label, else the tail of its id (the head of a ULID is its timestamp, alike for neighbours). */
export function nodeName(node: AdminNode): string {
  const label = node.label?.trim();
  if (label) return label;
  return node.node_id.length > 8 ? `…${node.node_id.slice(-8)}` : node.node_id;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** From this many days on a stamp is a date, not "N days ago". */
export const RELATIVE_DAYS = 7;

/**
 * How long ago `ms` was, as seen at `now` (both unix ms): "just now" under a minute, then minutes,
 * hours and days ago, then the date in the active locale. A stamp ahead of `now` (clock skew) is "just now".
 */
export function relativeTime(ms: number, now: number): string {
  const age = now - ms;
  if (age < MINUTE) return t`just now`;
  if (age < HOUR) {
    const minutes = Math.floor(age / MINUTE);
    return t`${plural(minutes, { one: "# minute ago", other: "# minutes ago" })}`;
  }
  if (age < DAY) {
    const hours = Math.floor(age / HOUR);
    return t`${plural(hours, { one: "# hour ago", other: "# hours ago" })}`;
  }
  if (age < RELATIVE_DAYS * DAY) {
    const days = Math.floor(age / DAY);
    return t`${plural(days, { one: "# day ago", other: "# days ago" })}`;
  }
  return i18n.date(new Date(ms), { dateStyle: "medium" });
}

/** The state line of a device: the lamp (as `Line` of the Setup steps draws it) and the words. */
export interface NodeStatus {
  kind: "own" | "revoked" | "seen" | "never";
  tone: Tone;
  lit: boolean;
  text: string;
}

/** Revoked or forgotten: the server no longer lets the device in. */
function isGone(node: AdminNode): boolean {
  return !!node.revoked_at || !!node.forgotten_at;
}

/**
 * The state of one device. A revoked one says so first, even when it is this PC's own node: a lit
 * "This PC" would be a lie then.
 */
export function nodeStatus(node: AdminNode, ownNodeId: string | null, now: number): NodeStatus {
  if (isGone(node)) return { kind: "revoked", tone: "stop", lit: true, text: t`Revoked` };
  if (node.node_id === ownNodeId) return { kind: "own", tone: "run", lit: true, text: t`This PC` };
  if (node.last_seen_at != null) {
    const when = relativeTime(node.last_seen_at, now);
    return { kind: "seen", tone: "run", lit: true, text: t`Seen ${when}` };
  }
  return { kind: "never", tone: "warn", lit: false, text: t`Never seen` };
}

/** "Revoke" is offered for a device that still gets in, and never for the PC the assistant runs on. */
export function canRevoke(node: AdminNode, ownNodeId: string | null): boolean {
  return !isGone(node) && node.node_id !== ownNodeId;
}

/** The name field of the Add-a-person form: one to 200 characters once trimmed. */
export function canAddPerson(name: string): boolean {
  const length = name.trim().length;
  return length >= 1 && length <= MAX_NAME_LENGTH;
}

/** The moment an invite expires, as the invite view says it: day, month and time in the active locale. */
export function inviteStamp(ms: number): string {
  return i18n.date(new Date(ms), {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** What the person at the PC tells the one with the phone (the Mac's invite sheet); `validUntil` is `inviteStamp`. */
export function inviteInstructions(validUntil: string): string {
  return t`One person, one use. On the phone: Connect (scan the QR or type the address), then Sign in with this code. Valid until ${validUntil}`;
}

/** A rejection of the People tab's commands in words; the rest are the Setup steps' phrases. */
export function peopleErrorText(code: string): string {
  const [name] = code.split(": ");
  switch (name) {
    case "node_not_found":
      return t`That device is already gone from the server. Refresh the list.`;
    case "person_not_found":
      return t`That person is gone from the server. Refresh the list and try again.`;
    case "invalid":
      return t`The server did not accept that name or role. Check them and try again.`;
    case "forbidden":
      return t`Only an administrator can add people, issue invites or revoke devices.`;
    case "not paired":
      return t`Pair this PC with the server first: enter an invite on the Overview tab.`;
    default:
      return setupErrorText(code);
  }
}
