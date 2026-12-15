// The server's notification stream for phones (contracts §174): the open streams of
// `GET /api/notify/stream`, who is connected (presence), what each device acknowledged, and the
// words of one frame. In memory only; empty after a restart until the clients reconnect.
//
// The hand-off is `Notifier.onCreated` (after the commit, never for a replay, a recovery or a muted
// import): `publish` gives the notification to every open stream of its person, in commit order.
// A stream (`notify-stream-routes.ts`) subscribes before it reads its backlog and checks its own
// credential before each frame; this file knows nothing of HTTP.

import type { NotificationKind, NotificationParams } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import { type NotifyLocale, notificationLine, notifyLocale, recordPath } from "./notify-texts.ts";
import { RateLimiter, type RateLimitVerdict } from "./ratelimit.ts";

/** Connects a minute per device: a reconnect loop without back-off is refused (174.2). */
export const NOTIFY_CONNECTS_PER_MINUTE = 30;
/** Streams of the open app per device: a browser's tabs share one node; a fifth closes the oldest. */
export const APP_STREAMS_PER_DEVICE = 4;
/** Streams per person, all devices; the oldest goes. */
export const STREAMS_PER_PERSON = 10;
/** Frames waiting unsent: a stream past this is a stalled reader and ends. */
export const UNSENT_FRAMES_MAX = 200;
/** Acknowledged ids kept per device. */
export const ACKS_KEPT_PER_DEVICE = 200;
/** Ids in one `POST /api/notify/ack`. */
export const ACK_IDS_MAX = 50;
/** The backlog of a resume: unread rows of the last 7 days, at most the 50 newest. */
export const BACKLOG_DAYS = 7;
export const BACKLOG_MAX = 50;
/** `retry:` the first line of a stream tells an EventSource to wait, in ms. */
export const STREAM_RETRY_MS = 5000;
/** The title of a frame when neither the record's site nor the organization has a name. */
export const FRAME_TITLE_FALLBACK = "LineKeeper Up";

const DAY_MS = 86_400_000;

export type StreamVia = "app" | "service";

/** Why the server ends a stream (the client reconnects with `Last-Event-ID`). */
export type StreamEnd = "replaced" | "limit" | "shutdown" | "restore" | "stalled";

/** What `Notifier.onCreated` hands over: the row of a notification just committed. */
export interface CreatedNotification {
  id: string;
  person_id: string;
  kind: NotificationKind;
  entity: string;
  entity_id: string;
  params: NotificationParams | null;
  created_at: number;
}

/** The data of one `event: notification` frame (174.3): the in-app line, nothing more. */
export interface NotifyFrame {
  id: string;
  kind: NotificationKind;
  title: string;
  text: string;
  link: string;
  created_at: number;
  site_id: string | null;
}

/** What a registered stream gives the registry: take a notification, and be told to end. */
export interface StreamSink {
  push(n: CreatedNotification): void;
  end(why: StreamEnd): void;
}

export interface StreamHandle {
  /** Unregisters the stream (idempotent; the registry may have done it already). */
  close(): void;
}

/** One connected device of a person (`devicesOf`). */
export interface StreamDevice {
  node_id: string;
  /** `service` while the device's background service is connected, else `app`. */
  via: StreamVia;
  /** When the device's oldest open stream connected (ms). */
  since: number;
  last_ack_at: number | null;
}

interface Entry {
  seq: number;
  person_id: string;
  node_id: string;
  via: StreamVia;
  since: number;
  sink: StreamSink;
}

interface Device {
  node_id: string;
  entries: Set<Entry>;
  last_ack_at: number | null;
  /** The ids this device acknowledged, oldest first (a Set keeps insertion order). */
  acks: Set<string>;
}

export class NotifyStreams {
  private readonly now: () => number;
  private readonly connects = new RateLimiter({
    attempts: NOTIFY_CONNECTS_PER_MINUTE,
    windowMs: 60_000,
  });
  /** Person → node → device. A device exists while it has an open stream. */
  private readonly people = new Map<string, Map<string, Device>>();
  private seq = 0;

  constructor(opts: { now: () => number }) {
    this.now = opts.now;
  }

  /**
   * Counts one connect of a device against its limit: `allowed` false is `429 rate_limited`
   * with `Retry-After`. A refused connect is not counted again.
   */
  admit(nodeId: string): RateLimitVerdict {
    const at = this.now();
    const verdict = this.connects.check(nodeId, at);
    if (verdict.allowed) this.connects.fail(nodeId, at);
    return verdict;
  }

  /**
   * Registers a stream and enforces the limits (174.5): per device one `service` stream (a new one
   * closes the older) and up to four `app` streams; at most ten per person. The streams it closes
   * are told (`end`) and gone from the registry before this returns.
   */
  open(args: {
    person_id: string;
    node_id: string;
    via: StreamVia;
    sink: StreamSink;
  }): StreamHandle {
    const entry: Entry = {
      seq: ++this.seq,
      person_id: args.person_id,
      node_id: args.node_id,
      via: args.via,
      since: this.now(),
      sink: args.sink,
    };
    let devices = this.people.get(entry.person_id);
    if (!devices) {
      devices = new Map();
      this.people.set(entry.person_id, devices);
    }
    let device = devices.get(entry.node_id);
    if (!device) {
      device = { node_id: entry.node_id, entries: new Set(), last_ack_at: null, acks: new Set() };
      devices.set(entry.node_id, device);
    }
    device.entries.add(entry);

    const same = [...device.entries].filter((e) => e.via === entry.via && e !== entry);
    // Oldest first: a service stream replaces its predecessor, the fifth app stream the oldest.
    const keep = entry.via === "service" ? 0 : APP_STREAMS_PER_DEVICE - 1;
    for (const old of same.slice(0, Math.max(0, same.length - keep))) this.end(old, "replaced");

    const all = [...devices.values()].flatMap((d) => [...d.entries]).sort((a, b) => a.seq - b.seq);
    for (const old of all.slice(0, Math.max(0, all.length - STREAMS_PER_PERSON))) {
      if (old !== entry) this.end(old, "limit");
    }
    return { close: () => this.drop(entry) };
  }

  private drop(entry: Entry): void {
    const devices = this.people.get(entry.person_id);
    const device = devices?.get(entry.node_id);
    if (!devices || !device) return;
    device.entries.delete(entry);
    if (device.entries.size === 0) devices.delete(entry.node_id);
    if (devices.size === 0) this.people.delete(entry.person_id);
  }

  private end(entry: Entry, why: StreamEnd): void {
    this.drop(entry);
    try {
      entry.sink.end(why);
    } catch {
      // The stream is gone already.
    }
  }

  /** Hands a created notification to every open stream of its person. Never throws. */
  publish(n: CreatedNotification): void {
    const devices = this.people.get(n.person_id);
    if (!devices) return;
    for (const device of [...devices.values()]) {
      for (const entry of [...device.entries]) {
        try {
          entry.sink.push(n);
        } catch {
          // One stream's failure is not another's.
        }
      }
    }
  }

  /** Ends every stream (shutdown, a restore that swapped the database). */
  closeAll(why: StreamEnd): void {
    const entries = [...this.people.values()].flatMap((devices) =>
      [...devices.values()].flatMap((d) => [...d.entries]),
    );
    this.people.clear();
    for (const entry of entries) {
      try {
        entry.sink.end(why);
      } catch {
        // Gone already.
      }
    }
  }

  // ----- presence (J.7, J.6) -----

  /** Whether the person's device has a stream open now. */
  isConnected(personId: string, nodeId: string): boolean {
    return this.people.get(personId)?.has(nodeId) ?? false;
  }

  /** Whether the device acknowledged the notification (it is connected and sent the ack). */
  acked(personId: string, nodeId: string, notificationId: string): boolean {
    return this.people.get(personId)?.get(nodeId)?.acks.has(notificationId) ?? false;
  }

  /** The person's connected devices, the longest connected first. */
  devicesOf(personId: string): StreamDevice[] {
    const out: StreamDevice[] = [];
    for (const device of this.people.get(personId)?.values() ?? []) {
      const entries = [...device.entries];
      out.push({
        node_id: device.node_id,
        via: entries.some((e) => e.via === "service") ? "service" : "app",
        since: Math.min(...entries.map((e) => e.since)),
        last_ack_at: device.last_ack_at,
      });
    }
    return out.sort((a, b) => a.since - b.since || a.node_id.localeCompare(b.node_id));
  }

  /**
   * Records ids a device acknowledged (174.5); the caller has already kept only the person's own.
   * A device with no open stream has no presence to record into: nothing happens.
   */
  ack(personId: string, nodeId: string, ids: readonly string[]): void {
    const device = this.people.get(personId)?.get(nodeId);
    if (!device) return;
    for (const id of ids) {
      device.acks.delete(id);
      device.acks.add(id);
    }
    while (device.acks.size > ACKS_KEPT_PER_DEVICE) {
      const oldest = device.acks.values().next().value;
      if (oldest === undefined) break;
      device.acks.delete(oldest);
    }
    device.last_ack_at = this.now();
  }
}

// ----- the words of a frame (174.3) and the backlog (174.4) -----

/** The part of the authority's store a frame is built from. */
export interface FrameSource {
  get(entity: string, entityId: string): EntityState | undefined;
  scan(entity: string): Iterable<EntityState>;
  /** The live organization's name, or null. */
  orgName(): string | null;
}

/** Records with no site of their own in a frame: the organization's (a pending device, a vendor…). */
const ORG_WIDE = new Set(["pair_request", "person", "vendor", "webhook", "automation"]);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** The record's site: a `site` notification (the digest) is its own; an org-wide record has none. */
function siteOf(src: FrameSource, entity: string, entityId: string): string | null {
  if (entity === "site") return entityId;
  if (ORG_WIDE.has(entity)) return null;
  const state = src.get(entity, entityId);
  return state?.cls === "editable" ? text(state.fields.site_id) : null;
}

/** The language of a person's frames: their own, else the connect's `Accept-Language`, else English. */
export function frameLocale(
  personLocale: unknown,
  acceptLanguage: string | null | undefined,
): NotifyLocale {
  const own = text(personLocale);
  if (own) return notifyLocale(own);
  const first = acceptLanguage?.split(",")[0]?.split(";")[0]?.trim();
  return notifyLocale(first);
}

/** One frame: the in-app line and the path of its record, titled by the record's site. */
export function notificationFrame(
  n: Pick<CreatedNotification, "id" | "kind" | "entity" | "entity_id" | "params" | "created_at">,
  locale: NotifyLocale,
  src: FrameSource,
): NotifyFrame {
  const siteId = siteOf(src, n.entity, n.entity_id);
  const site = siteId ? src.get("site", siteId) : undefined;
  const siteName =
    site?.cls === "editable" && !site.fields.deleted_at ? text(site.fields.name) : null;
  return {
    id: n.id,
    kind: n.kind,
    title: siteName ?? src.orgName() ?? FRAME_TITLE_FALLBACK,
    text: notificationLine(locale, n.kind, n.params),
    link: recordPath(n.entity, n.entity_id),
    created_at: n.created_at,
    site_id: siteId,
  };
}

/** A live notification row of the store as the hand-off shape, or null for any other state. */
export function createdOf(state: EntityState | undefined): CreatedNotification | null {
  if (state?.cls !== "editable" || state.entity !== "notification") return null;
  const f = state.fields;
  if (f.deleted_at != null || typeof f.person_id !== "string") return null;
  return {
    id: state.entity_id,
    person_id: f.person_id,
    kind: f.kind as NotificationKind,
    entity: String(f.entity),
    entity_id: String(f.entity_id),
    params: (f.params as NotificationParams | null | undefined) ?? null,
    created_at: typeof f.created_at === "number" ? f.created_at : 0,
  };
}

function byCreated(a: CreatedNotification, b: CreatedNotification): number {
  return a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * What a resume replays (174.4), oldest first: with the id of the person's own live row, their
 * unread live rows created after it, ordered by `(created_at, id)` (a sweep's derived id carries
 * the sweep's time, so the id alone does not order); with an unknown id (pruned, another person's,
 * from before a restore) their newest unread rows; with no id nothing. Always the last 7 days,
 * at most the 50 newest. A read row is never replayed.
 */
export function backlogOf(
  src: Pick<FrameSource, "get" | "scan">,
  personId: string,
  lastEventId: string | null,
  now: number,
): CreatedNotification[] {
  if (lastEventId === null) return [];
  const cursor = createdOf(src.get("notification", lastEventId));
  const after = cursor && cursor.person_id === personId ? cursor : null;
  const since = now - BACKLOG_DAYS * DAY_MS;
  const rows: CreatedNotification[] = [];
  for (const state of src.scan("notification")) {
    if (state.cls !== "editable" || state.fields.person_id !== personId) continue;
    if (state.fields.read_at != null) continue;
    const row = createdOf(state);
    if (!row || row.created_at <= since) continue;
    if (after && byCreated(row, after) <= 0) continue;
    rows.push(row);
  }
  return rows.sort(byCreated).slice(-BACKLOG_MAX);
}
