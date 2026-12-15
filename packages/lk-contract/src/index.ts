// @lkup/lk-contract — the contract between a LineKeeper On device and LineKeeper Up (contracts §146).
// The device calls LK Up (`/api/lk/v1/*`); LK Up never calls the device and never commands it. The
// request bodies are Zod schemas here and the single source of truth: the copy the device side tests
// against is generated from `lkJsonSchemas()`, never written by hand.

import { z } from "zod";

/** The contract's name and version; `hello` and `events` carry it, another value is `contract_unsupported`. */
export const LK_CONTRACT = "lk-contract/1";
/** Events in one `POST /api/lk/v1/events`. */
export const LK_EVENTS_MAX = 100;
/** Past this a device's `sent_at` is `clock_skew` and nothing of the batch is stored. */
export const LK_CLOCK_SKEW_MAX_MS = 300_000;
/** An event stamped later than `sent_at` by more than this is `in_future`. */
export const LK_FUTURE_SLACK_MS = 60_000;
/** A stop the asset already has within this of the device's `at` is adopted, not duplicated. */
export const LK_ADOPT_WINDOW_MS = 900_000;
/** The secret of a device link: `lkdev_` + 32 random bytes, base64url. */
export const LK_DEVICE_SECRET_RE = /^lkdev_[A-Za-z0-9_-]{43}$/;
/** The longest alarm code and alarm text of a `stop_cause` (contracts §148). */
export const LK_STOP_CAUSE_CODE_MAX = 64;
export const LK_STOP_CAUSE_TEXT_MAX = 200;
/** The device's own id (a UUID v4 on LK On). */
export const LK_DEVICE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
/** An event's id: unique per device for ever. */
export const LK_EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** The longest text, most recent lines and most candidate areas of a `help_request` (contracts §149). */
export const LK_HELP_TEXT_MAX = 500;
export const LK_HELP_RECENT_MAX = 12;
export const LK_HELP_CANDIDATES_MAX = 5;
/**
 * The longest `graph_summary` of a `run_state`, `help_request` or `finding_opened` (contracts §181.3):
 * the device's one-line account of its finding graph («between A → B», the delay on it, the first
 * three candidates).
 */
export const LK_GRAPH_SUMMARY_MAX = 500;
/**
 * How long after a stop ends a `finding_opened` still counts for it (contracts §181.3): two
 * evaluations of the device's findings at its longest interval, a finding opening one to two
 * minutes after the stop it explains.
 */
export const LK_STOP_CONTEXT_GRACE_MS = 600_000;
/** Ids in one `GET /api/lk/v1/requests` (contracts §149.4). */
export const LK_REQUEST_IDS_MAX = 20;

/** What a `counter` event counts (contracts §150.1): seconds of running, or cycles. */
export const LK_COUNTERS = ["run_seconds", "cycles"] as const;
export type LkCounter = (typeof LK_COUNTERS)[number];
/** The largest total of a `counter` event (contracts §150.1), far past any machine's life. */
export const LK_COUNTER_TOTAL_MAX = 10 ** 12;

/** The key of a finding (contracts §151.1): stable for as long as the device sees the same finding. */
export const LK_FINDING_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** How serious a finding is; only these two travel (contracts §151.1). */
export const LK_FINDING_SEVERITIES = ["warning", "critical"] as const;
export type LkFindingSeverity = (typeof LK_FINDING_SEVERITIES)[number];
/** The most candidate areas of a `finding_opened` (contracts §151.1). */
export const LK_FINDING_CANDIDATES_MAX = 5;

/** The files a device may send (contracts §152): the PLC program and the HMI export. The hello lists them as `files`. */
export const LK_FILE_SLOTS = ["program", "hmi"] as const;
export type LkFileSlot = (typeof LK_FILE_SLOTS)[number];
/** The longest file name of a `POST /api/lk/v1/files` (contracts §152.1). */
export const LK_FILE_NAME_MAX = 200;
/** A `program` is an L5X when `<RSLogix5000Content` stands in the first this many bytes (contracts §152.1). */
export const LK_L5X_HEAD_BYTES = 4096;
/** Past the org's largest file by this many bytes a `POST /api/lk/v1/files` is `413 too_large` (contracts §152.1). */
export const LK_FILE_BODY_OVERHEAD = 64 * 1024;

/** The most rows and cabinet modules of a `readiness` snapshot (contracts §181.1). */
export const LK_READINESS_ROWS_MAX = 12;
export const LK_READINESS_MODULES_MAX = 40;
/** The longest `detail` of a readiness row (contracts §181.1). */
export const LK_READINESS_DETAIL_MAX = 200;
/** The key of a readiness row: lower-case letters, digits and `_` (`program`, `hmi`, `drive`, …). */
export const LK_READINESS_KEY_RE = /^[a-z0-9_]{1,32}$/;
/** What the device knows of one thing it could save for a recovery (contracts §181.1). */
export const LK_READINESS_STATUSES = ["saved", "stale", "missing", "unknown"] as const;
export type LkReadinessStatus = (typeof LK_READINESS_STATUSES)[number];
/** What a module of the control cabinet is, as the device words it (contracts §181.1). */
export const LK_CABINET_ROLES = ["controller", "io", "drive", "comm", "other"] as const;
export type LkCabinetRole = (typeof LK_CABINET_ROLES)[number];

/** The most mechanism groups a `map_status` lists (contracts §181.2). */
export const LK_MAP_GROUPS_MAX = 30;
/** The longest name of a mechanism group and the longest finding code of one (contracts §181.2). */
export const LK_MAP_GROUP_MAX = 80;
export const LK_MAP_FINDING_CODE_MAX = 64;
/** What the device says of one mechanism: `ok`, `drift` (slower than before) or `finding` (contracts §181.2). */
export const LK_MAP_STATES = ["ok", "drift", "finding"] as const;
export type LkMapState = (typeof LK_MAP_STATES)[number];

/** The most documents, parts, refs per part and sheets per part of a `drawing_parts` snapshot (contracts §189.1). */
export const LK_DRAWING_DOCUMENTS_MAX = 8;
export const LK_DRAWING_PARTS_MAX = 100;
export const LK_DRAWING_FOR_MAX = 12;
export const LK_DRAWING_SHEETS_MAX = 8;
/** What the device says made a part row: `person` (a person's entry), `text` (read from the file's text) or `ai` (contracts §189.1). */
export const LK_DRAWING_BY = ["person", "text", "ai"] as const;
export type LkDrawingBy = (typeof LK_DRAWING_BY)[number];

/**
 * The event kinds LK Up accepts in v1 (`stop_cause` from contracts §148, `help_request` from §149,
 * `counter` from §150, `finding_opened` and `finding_closed` from §151, `readiness` from §181.1,
 * `map_status` from §181.2, `drawing_parts` from §189.1). The hello lists them as `accepts`, in this order.
 */
export const LK_EVENT_KINDS = [
  "run_state",
  "stop_cause",
  "help_request",
  "counter",
  "finding_opened",
  "finding_closed",
  "readiness",
  "map_status",
  "drawing_parts",
] as const;
export type LkEventKind = (typeof LK_EVENT_KINDS)[number];

/** Why an event was `ignored`: «done, never send it again». */
export const LK_IGNORE_REASONS = [
  "invalid_event",
  "unknown_kind",
  "in_future",
  "event_id_reused",
  "already_stopped",
  "before_start",
  "rejected",
  "not_stopped",
  "already_ended",
  "stop_gone",
  "no_stop",
  "meter_gone",
  "no_finding",
  "stale_snapshot",
] as const;
export type LkIgnoreReason = (typeof LK_IGNORE_REASONS)[number];

// ----- request bodies --------------------------------------------------------------------------

/** Epoch milliseconds on the sender's clock. */
const epochMs = z.number().int().nonnegative();
const deviceId = z.string().regex(LK_DEVICE_ID_RE);

/** `POST /api/lk/v1/hello`. */
export const LkHelloSchema = z.object({
  contract: z.literal(LK_CONTRACT),
  device_id: deviceId,
  device_name: z.string().min(1).max(80),
  software: z.string().min(1).max(40),
  sent_at: epochMs,
});
export type LkHello = z.infer<typeof LkHelloSchema>;

/** `POST /api/lk/v1/events`: the envelope only; each event is checked on its own (`invalid_event`). */
export const LkEventsEnvelopeSchema = z.object({
  contract: z.literal(LK_CONTRACT),
  device_id: deviceId,
  sent_at: epochMs,
  events: z.array(z.unknown()).min(1).max(LK_EVENTS_MAX),
});
export type LkEventsEnvelope = z.infer<typeof LkEventsEnvelopeSchema>;

/**
 * What the device's diagnosis says (contracts §149.1): the finding of a `help_request`, and — since
 * §181.3 — the device's most severe finding open at a stop. `candidates` is required (an empty
 * array when there is none); the other properties are left out, never `null`.
 */
const findingBody = z.object({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(500),
  upstream: z.string().min(1).max(120).optional(),
  downstream: z.string().min(1).max(120).optional(),
  candidates: z.array(z.string().min(1).max(120)).max(LK_HELP_CANDIDATES_MAX),
  check_first: z.string().min(1).max(200).optional(),
});

/** One line of the finding graph (contracts §181.3). */
const graphSummary = z.string().min(1).max(LK_GRAPH_SUMMARY_MAX);

/**
 * The v1 event: the machine stopped or runs again, at `at` on the device clock. A `stopped` may
 * carry `finding` and `graph_summary` — the device's most severe finding open at the stop (contracts
 * §181.3, LK On M10); on `running` both are ignored. An older server strips them.
 */
export const LkRunStateEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("run_state"),
  at: epochMs,
  state: z.enum(["stopped", "running"]),
  finding: findingBody.optional(),
  graph_summary: graphSummary.optional(),
});
export type LkRunStateEvent = z.infer<typeof LkRunStateEventSchema>;

/**
 * The alarm that opened a stop (contracts §148): sent when the device knows it, which may be after
 * the `stopped` event. `at` is the device-clock time of the alarm and must lie inside the stop it
 * names (open at `at`, or ended at or after it). `text` may be empty.
 */
export const LkStopCauseEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("stop_cause"),
  at: epochMs,
  code: z.string().min(1).max(LK_STOP_CAUSE_CODE_MAX),
  text: z.string().max(LK_STOP_CAUSE_TEXT_MAX),
});
export type LkStopCauseEvent = z.infer<typeof LkStopCauseEventSchema>;

/**
 * «Call maintenance» pressed at the machine (contracts §149): a request on the asset. `person` is who
 * is signed in at the device's screen, `finding` what the device's diagnosis says (and
 * `graph_summary` one line of its finding graph, contracts §181.3), `recent` the last events on the
 * device, oldest first. An optional property is left out, never `null`.
 */
export const LkHelpRequestEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("help_request"),
  at: epochMs,
  text: z.string().max(LK_HELP_TEXT_MAX),
  person: z.string().min(1).max(60).optional(),
  finding: findingBody.optional(),
  graph_summary: graphSummary.optional(),
  recent: z
    .array(z.object({ at: epochMs, line: z.string().min(1).max(200) }))
    .max(LK_HELP_RECENT_MAX),
});
export type LkHelpRequestEvent = z.infer<typeof LkHelpRequestEventSchema>;

/**
 * The device's own running total (contracts §150): seconds of running, or cycles, as an integer. It
 * never goes down on the same device (a restart keeps it); a factory reset, or another device,
 * starts again from 0. The total is sent, never an increment.
 */
export const LkCounterEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("counter"),
  at: epochMs,
  counter: z.enum(LK_COUNTERS),
  total: z.number().int().min(0).max(LK_COUNTER_TOTAL_MAX),
});
export type LkCounterEvent = z.infer<typeof LkCounterEventSchema>;

/**
 * The device sees a finding (contracts §151.1): `key` names it for as long as it is the same finding
 * (`f1:` + 20 hex characters on LK On), `at` is when the device opened it. `subject` is the label of
 * the signal it is about, `upstream` and `downstream` the ends of the fault boundary, `candidates`
 * the areas to look at (an empty array when there are none), `graph_summary` one line of the
 * device's finding graph (contracts §181.3). An optional property is left out, never `null`.
 */
export const LkFindingOpenedEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("finding_opened"),
  at: epochMs,
  key: z.string().regex(LK_FINDING_KEY_RE),
  code: z.string().min(1).max(64),
  severity: z.enum(LK_FINDING_SEVERITIES),
  message: z.string().min(1).max(500),
  subject: z.string().min(1).max(120).optional(),
  upstream: z.string().min(1).max(120).optional(),
  downstream: z.string().min(1).max(120).optional(),
  candidates: z.array(z.string().min(1).max(120)).max(LK_FINDING_CANDIDATES_MAX),
  check_first: z.string().min(1).max(200).optional(),
  graph_summary: graphSummary.optional(),
});
export type LkFindingOpenedEvent = z.infer<typeof LkFindingOpenedEventSchema>;

/** The device no longer sees the finding of `key`, as of `at` (contracts §151.1). */
export const LkFindingClosedEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("finding_closed"),
  at: epochMs,
  key: z.string().regex(LK_FINDING_KEY_RE),
});
export type LkFindingClosedEvent = z.infer<typeof LkFindingClosedEventSchema>;

/** A count of the cabinet or of the machine map (contracts §181.1, §181.2): an integer of 0 to 9999. */
const cabinetCount = z.number().int().min(0).max(9999);

/**
 * The device's recovery readiness and control cabinet (contracts §181.1): what it has saved of the
 * machine (`rows`, 1–12, keys unique, each with a status and the day it concerns) and the modules the
 * kept program expects (`cabinet`, optional: no program kept, or not a PLC machine). Only the newest
 * snapshot is kept: an `at` that is not later than the stored one is `ignored`, `stale_snapshot`. An
 * optional property is left out, never `null`; a row's `todo` (device screens) does not travel.
 */
export const LkReadinessEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("readiness"),
  at: epochMs,
  rows: z
    .array(
      z.object({
        key: z.string().regex(LK_READINESS_KEY_RE),
        label: z.string().min(1).max(60),
        status: z.enum(LK_READINESS_STATUSES),
        at: epochMs.optional(),
        detail: z.string().max(LK_READINESS_DETAIL_MAX),
      }),
    )
    .min(1)
    .max(LK_READINESS_ROWS_MAX)
    .refine((rows) => new Set(rows.map((r) => r.key)).size === rows.length, {
      message: "keys must be unique",
    }),
  cabinet: z
    .object({
      counts: z.object({
        controller: cabinetCount,
        io: cabinetCount,
        drive: cabinetCount,
        comm: cabinetCount,
        other: cabinetCount,
      }),
      modules: z
        .array(
          z.object({
            name: z.string().min(1).max(80),
            catalog: z.string().max(64),
            revision: z.string().min(1).max(16).optional(),
            slot: z.string().min(1).max(60).optional(),
            role: z.enum(LK_CABINET_ROLES),
          }),
        )
        .max(LK_READINESS_MODULES_MAX),
      more: cabinetCount,
    })
    .optional(),
});
export type LkReadinessEvent = z.infer<typeof LkReadinessEventSchema>;

/**
 * The state of each mechanism the device's mechanics named (contracts §181.2): not the model — no
 * edges, no signal names, no delays. `groups` 0–30 in the device's order, names unique (empty = no
 * mechanism named), each with a state, how many signals it holds and, with state `finding`, the
 * code of its most severe finding; `more` counts the groups not listed. Only the newest snapshot is
 * kept: an `at` that is not later than the stored one is `ignored`, `stale_snapshot`. An optional
 * property is left out, never `null`.
 */
export const LkMapStatusEventSchema = z.object({
  event_id: z.string().regex(LK_EVENT_ID_RE),
  kind: z.literal("map_status"),
  at: epochMs,
  groups: z
    .array(
      z.object({
        group: z.string().min(1).max(LK_MAP_GROUP_MAX),
        state: z.enum(LK_MAP_STATES),
        signals: cabinetCount,
        finding_code: z.string().min(1).max(LK_MAP_FINDING_CODE_MAX).optional(),
      }),
    )
    .max(LK_MAP_GROUPS_MAX)
    .refine((groups) => new Set(groups.map((g) => g.group)).size === groups.length, {
      message: "group names must be unique",
    }),
  more: cabinetCount,
});
export type LkMapStatusEvent = z.infer<typeof LkMapStatusEventSchema>;

/**
 * The part numbers of the machine's drawing (contracts §189.1), the whole list each time. `drawing`
 * is absent when the machine keeps no wiring file now; then `parts` is `[]` and both counts are 0.
 * One item per number: two items whose `catalog` is equal trimmed and in any case are refused (the
 * identity on both sides is that key). With two or more documents every sheet names its `doc`, and a
 * `doc` is always a key of `documents`. An optional property is left out, never `null`. Not part of
 * `LK_EVENT_KINDS`: the server accepts it since wiring-parts-2.
 */
export const LkDrawingPartsEventSchema = z
  .object({
    event_id: z.string().regex(LK_EVENT_ID_RE),
    kind: z.literal("drawing_parts"),
    at: epochMs,
    drawing: z
      .object({
        documents: z
          .array(
            z.object({
              key: z.string().min(1).max(64),
              title: z.string().min(1).max(120),
              revision: z.string().min(1).max(20).optional(),
              date: z.string().min(1).max(20).optional(),
            }),
          )
          .min(1)
          .max(LK_DRAWING_DOCUMENTS_MAX)
          .refine((docs) => new Set(docs.map((d) => d.key)).size === docs.length, {
            message: "document keys must be unique",
          }),
      })
      .optional(),
    parts: z
      .array(
        z.object({
          catalog: z.string().min(1).max(64),
          maker: z.string().min(1).max(60).optional(),
          words: z.string().min(1).max(200).optional(),
          for: z
            .array(
              z.object({
                ref: z.string().min(1).max(32),
                kind: z.string().min(1).max(40).optional(),
              }),
            )
            .min(1)
            .max(LK_DRAWING_FOR_MAX),
          more_for: cabinetCount,
          sheets: z
            .array(
              z.object({
                doc: z.string().min(1).max(64).optional(),
                sheet: z.number().int().min(1).max(9999),
              }),
            )
            .min(1)
            .max(LK_DRAWING_SHEETS_MAX),
          by: z.enum(LK_DRAWING_BY),
          checked: z.boolean(),
          uncertain: z.boolean(),
        }),
      )
      .max(LK_DRAWING_PARTS_MAX),
    more: cabinetCount,
    without_number: cabinetCount,
  })
  .superRefine((ev, ctx) => {
    if (!ev.drawing) {
      if (ev.parts.length > 0 || ev.more !== 0 || ev.without_number !== 0) {
        ctx.addIssue({
          code: "custom",
          message: "no drawing: parts must be empty and both counts 0",
        });
      }
      return;
    }
    const docKeys = new Set(ev.drawing.documents.map((d) => d.key));
    const several = docKeys.size >= 2;
    const seen = new Set<string>();
    for (const [i, part] of ev.parts.entries()) {
      const key = part.catalog.trim().toUpperCase();
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", path: ["parts", i, "catalog"], message: "number repeated" });
      }
      seen.add(key);
      for (const [j, sheet] of part.sheets.entries()) {
        if (
          (several && sheet.doc === undefined) ||
          (sheet.doc !== undefined && !docKeys.has(sheet.doc))
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["parts", i, "sheets", j, "doc"],
            message: "a sheet names a document of the drawing",
          });
        }
      }
    }
  });
export type LkDrawingPartsEvent = z.infer<typeof LkDrawingPartsEventSchema>;

/**
 * The `meta` part of `POST /api/lk/v1/files` (contracts §152.1), a JSON object next to the `file`
 * part: which file this is (`slot`), the name the device keeps it under, the sha256 (lower-case hex)
 * and size of the bytes, and when the device took them (`taken_at`).
 */
export const LkFileMetaSchema = z.object({
  contract: z.literal(LK_CONTRACT),
  device_id: deviceId,
  sent_at: epochMs,
  slot: z.enum(LK_FILE_SLOTS),
  file_name: z
    .string()
    .min(1)
    .max(LK_FILE_NAME_MAX)
    .regex(/^[^/\\]+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().min(1),
  taken_at: epochMs,
});
export type LkFileMeta = z.infer<typeof LkFileMetaSchema>;

// ----- answers ---------------------------------------------------------------------------------

/** `200` of `POST /api/lk/v1/hello`. Nothing in it is an instruction to the device. */
export interface LkHelloAnswer {
  link_id: string;
  instance_id: string;
  asset: { id: string; code: string | null; name: string };
  site: { id: string; name: string };
  server_time: number;
  accepts: LkEventKind[];
  /** The files `POST /api/lk/v1/files` takes (contracts §152.4); an older server leaves it out. */
  files?: LkFileSlot[];
  /**
   * What the device may read (contracts §193.1): `requests` (§149.4), `machine` (§193). An older server
   * leaves it out; the device then never asks for the machine.
   */
  reads?: LkRead[];
}

/** `200` of `POST /api/lk/v1/files` (contracts §152.2): all three statuses mean «done for this sha256». */
export interface LkFileAnswer {
  status: "accepted" | "unchanged" | "ignored";
  /** `document_gone` for an `ignored` file: the document was removed in LK Up. */
  reason?: "document_gone";
  document_id?: string;
  revision_id?: string;
}

export type LkEventStatus = "accepted" | "duplicate" | "ignored";

/**
 * One event's result, in the order sent. `event_id` is null for an event that carries none (or not a
 * string). All three statuses mean «done, never send it again»; only a non-200 answer keeps a batch.
 * `detail` is the authority's own reason for a `rejected` event, on the first answer only.
 */
export interface LkEventResult {
  event_id: string | null;
  status: LkEventStatus;
  reason?: LkIgnoreReason;
  downtime_id?: string;
  /** A `help_request` or a `finding_*`: the request it made, joined or commented (contracts §149.2, §151). */
  request_id?: string;
  /**
   * A `help_request` that was the same call as an open request, or a `finding_opened` the open
   * request of its key already stood for: a comment or nothing, not a new request.
   */
  repeat?: true;
  detail?: string;
}

/** `200` of `POST /api/lk/v1/events`. */
export interface LkEventsAnswer {
  server_time: number;
  results: LkEventResult[];
}

/** The state of a help request as the device is told it (contracts §149.4). */
export const LK_REQUEST_STATES = [
  "new",
  "accepted",
  "in_progress",
  "done",
  "rejected",
  "gone",
] as const;
export type LkRequestState = (typeof LK_REQUEST_STATES)[number];

/** `200` of `GET /api/lk/v1/requests`: the asked ids that this link's help requests name, nothing else. */
export interface LkRequestsAnswer {
  server_time: number;
  requests: Array<{
    id: string;
    /** `REQ-12`; null until the authority numbers it. */
    number: string | null;
    state: LkRequestState;
    updated_at: number;
  }>;
}

/**
 * `409 clock_skew` of `POST /api/lk/v1/events`: nothing was stored. `skew_ms` is `server_time − sent_at`
 * (positive when the device clock is behind), the amount to add to the device clock to meet the server's.
 */
export interface LkClockSkewAnswer {
  error: "clock_skew";
  server_time: number;
  skew_ms: number;
}

// ----- the back path: «this machine in LK Up» (contracts §193) ---------------------------------

/** What a device may read, in this order (contracts §193.1); the hello lists them as `reads`. */
export const LK_READS = ["requests", "machine"] as const;
export type LkRead = (typeof LK_READS)[number];

/** How far back `done`, `parts`, `replaced` and `swaps` look: three years. */
export const LK_MACHINE_WINDOW_DAYS = 1095;
export const LK_MACHINE_OPEN_MAX = 20;
export const LK_MACHINE_DONE_MAX = 30;
export const LK_MACHINE_PARTS_MAX = 100;
export const LK_MACHINE_REPLACED_MAX = 200;
export const LK_MACHINE_SWAPS_MAX = 30;
export const LK_MACHINE_PM_MAX = 20;
/** The machine and at most this many live descendants by `parent_id`, at most this deep. */
export const LK_MACHINE_SCOPE_MAX = 200;
export const LK_MACHINE_DEPTH_MAX = 5;
/** A work order's title on the device. */
export const LK_MACHINE_TITLE_MAX = 120;
/** A work order's cause or action (the text; a code's label is at most 80). */
export const LK_MACHINE_TEXT_MAX = 200;
/** A name: the asset, a sub-asset (`on`), a part, a component, a position. */
export const LK_MACHINE_NAME_MAX = 200;
/** A record number as LK Up prints it: `WO-12`, `P-0042`. */
export const LK_MACHINE_NUMBER_MAX = 40;
/** A part's manufacturer number, as written in LK Up (`manufacturer_part_no`). */
export const LK_MACHINE_PART_NO_MAX = 200;
/** A planned-maintenance rule in words: «Every 250 h of Run hours (LineKeeper)». */
export const LK_MACHINE_RULE_MAX = 160;

const recordId = z.string().min(1).max(64);
const recordNumber = z.string().min(1).max(LK_MACHINE_NUMBER_MAX);
const machineName = z.string().min(1).max(LK_MACHINE_NAME_MAX);
const moreCount = z.number().int().min(0);
const LK_MACHINE_WO_TYPES = ["corrective", "preventive", "inspection", "other"] as const;
const LK_MACHINE_PRIORITIES = ["low", "medium", "high", "critical"] as const;

/**
 * `200` of `GET /api/lk/v1/machine` (contracts §193.1): the link's machine as LK Up holds it — open work, the
 * repairs, the parts used, the component swaps and the planned maintenance of the last three years — with no
 * person's name and no money. Lists newest first (`pm` soonest due first); an optional property is left out,
 * never `null`. Nothing in it is an instruction to the device.
 */
export const LkMachineAnswerSchema = z.object({
  server_time: epochMs,
  asset: z.object({
    id: recordId,
    code: recordNumber.optional(),
    name: machineName,
  }),
  link_url: z.string().min(1).max(500),
  window_days: z.literal(LK_MACHINE_WINDOW_DAYS),
  open: z
    .array(
      z.object({
        id: recordId,
        number: recordNumber.optional(),
        title: z.string().min(1).max(LK_MACHINE_TITLE_MAX),
        type: z.enum(LK_MACHINE_WO_TYPES),
        status: z.enum(["open", "in_progress", "on_hold"]),
        priority: z.enum(LK_MACHINE_PRIORITIES),
        due_at: epochMs.optional(),
        on: machineName.optional(),
      }),
    )
    .max(LK_MACHINE_OPEN_MAX),
  done: z
    .array(
      z.object({
        id: recordId,
        number: recordNumber.optional(),
        title: z.string().min(1).max(LK_MACHINE_TITLE_MAX),
        type: z.enum(LK_MACHINE_WO_TYPES),
        closed_at: epochMs,
        cause: z.string().min(1).max(LK_MACHINE_TEXT_MAX).optional(),
        action: z.string().min(1).max(LK_MACHINE_TEXT_MAX).optional(),
        quick_fix: z.boolean(),
        on: machineName.optional(),
      }),
    )
    .max(LK_MACHINE_DONE_MAX),
  parts: z
    .array(
      z.object({
        work_order_id: recordId,
        wo_number: recordNumber.optional(),
        at: epochMs,
        part: z.object({
          code: recordNumber.optional(),
          name: machineName,
          number: z.string().min(1).max(LK_MACHINE_PART_NO_MAX).optional(),
          maker: machineName.optional(),
        }),
        qty: z.number().positive(),
        unit: z.string().min(1).max(20),
        on: machineName.optional(),
      }),
    )
    .max(LK_MACHINE_PARTS_MAX),
  replaced: z
    .array(
      z.object({
        number: z.string().min(1).max(LK_MACHINE_PART_NO_MAX),
        last_at: epochMs,
        last_wo_id: recordId,
        last_wo_number: recordNumber.optional(),
        times: z.number().int().min(1),
        qty: z.number().positive(),
        unit: z.string().min(1).max(20),
      }),
    )
    .max(LK_MACHINE_REPLACED_MAX),
  swaps: z
    .array(
      z.object({
        at: epochMs,
        action: z.enum(["installed", "removed"]),
        position: machineName,
        serial: z.string().min(1).max(80),
        name: machineName,
        number: z.string().min(1).max(LK_MACHINE_PART_NO_MAX).optional(),
        wo_number: recordNumber.optional(),
      }),
    )
    .max(LK_MACHINE_SWAPS_MAX),
  pm: z
    .array(
      z.object({
        id: recordId,
        title: z.string().min(1).max(LK_MACHINE_TITLE_MAX),
        rule: z.string().min(1).max(LK_MACHINE_RULE_MAX),
        next_due_at: epochMs.optional(),
        last_done_at: epochMs.optional(),
        on: machineName.optional(),
      }),
    )
    .max(LK_MACHINE_PM_MAX),
  more: z.object({
    open: moreCount,
    done: moreCount,
    parts: moreCount,
    swaps: moreCount,
    pm: moreCount,
  }),
});
export type LkMachineAnswer = z.infer<typeof LkMachineAnswerSchema>;

// ----- provenance ------------------------------------------------------------------------------

/** The `_lk` metadata of an op the bridge made: the link's id and nothing else. */
export interface LkMeta {
  link: string;
}

/** The form of a record id (a ULID): the `_lk` link, a request id asked about in §149.4. */
export const LK_ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * The `_lk` of an op payload when it has the shape `{ link: <ULID> }` and nothing else, else null.
 * The shape alone does not make an op the bridge's: honour it only on the system actor's ops, as
 * `_rule` (contracts §146.6).
 */
export function lkMetaOf(payload: unknown): LkMeta | null {
  if (typeof payload !== "object" || payload === null) return null;
  const meta = (payload as Record<string, unknown>)._lk;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return null;
  const keys = Object.keys(meta);
  if (keys.length !== 1 || keys[0] !== "link") return null;
  const { link } = meta as Record<string, unknown>;
  return typeof link === "string" && LK_ULID_RE.test(link) ? { link } : null;
}

// ----- JSON Schema -----------------------------------------------------------------------------

/**
 * JSON Schema 2020-12 of the request bodies, and of the one answer the device checks (`machine`, contracts §193.1),
 * generated from the Zod schemas above.
 */
export function lkJsonSchemas(): {
  hello: Record<string, unknown>;
  events: Record<string, unknown>;
  run_state: Record<string, unknown>;
  stop_cause: Record<string, unknown>;
  help_request: Record<string, unknown>;
  counter: Record<string, unknown>;
  finding_opened: Record<string, unknown>;
  finding_closed: Record<string, unknown>;
  readiness: Record<string, unknown>;
  map_status: Record<string, unknown>;
  drawing_parts: Record<string, unknown>;
  file_meta: Record<string, unknown>;
  machine: Record<string, unknown>;
} {
  const make = (schema: z.ZodType): Record<string, unknown> =>
    z.toJSONSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  return {
    hello: make(LkHelloSchema),
    events: make(LkEventsEnvelopeSchema),
    run_state: make(LkRunStateEventSchema),
    stop_cause: make(LkStopCauseEventSchema),
    help_request: make(LkHelpRequestEventSchema),
    counter: make(LkCounterEventSchema),
    finding_opened: make(LkFindingOpenedEventSchema),
    finding_closed: make(LkFindingClosedEventSchema),
    readiness: make(LkReadinessEventSchema),
    map_status: make(LkMapStatusEventSchema),
    drawing_parts: make(LkDrawingPartsEventSchema),
    file_meta: make(LkFileMetaSchema),
    machine: make(LkMachineAnswerSchema),
  };
}
