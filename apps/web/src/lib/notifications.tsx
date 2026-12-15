// Notifications in the app (plan 3.3 item 11; contracts §25): the person's own `notification`
// rows from the replica (the read matrix sends nobody else's), newest first; the text rendered
// from `kind` + `params` in the reader's language — never stored; where a tap goes; and marking
// read, which is an ordinary `read_at` update through the sync queue (offline too). A notification
// about a record this replica knows to be deleted is hidden, from the list and from the bell
// (contracts §46: no phantom notifications).

import { useLingui } from "@lingui/react/macro";
import { NOTIFICATION_KINDS, type NotificationKind, ROLES, type Role } from "@lkup/schema";
import type { EditableState, ReadableStore } from "@lkup/sync";
import { useCallback, useMemo } from "react";
import { useSync } from "../sync/context.tsx";
import { useLive, useStore } from "../sync/replica.ts";
import { useStreamedIds } from "./notify-banners.ts";
import { formatCalendarDate } from "./skills.ts";

/**
 * The per-kind switches of My notifications in the order a person thinks about them (contracts
 * §25, §47). `KIND_MIN_ROLE` hides a switch from roles the kind never reaches; every kind of
 * `NOTIFICATION_KINDS` is offered to some role (`Notifications.test.tsx` keeps it so).
 */
export const KIND_ORDER: readonly NotificationKind[] = [
  "wo_assigned",
  "wo_team_assigned",
  "pm_generated",
  "checklist_out_of_limits",
  "wo_approval_requested",
  "wo_approval_decided",
  "wo_comment",
  "mention",
  "wo_overdue",
  "tool_overdue",
  "automation_notice",
  "daily_digest",
  "certification_expiring",
  "wo_done",
  "request_new",
  "remark_new",
  "remark_seen",
  "remark_fixed",
  "request_accepted",
  "request_rejected",
  "stock_negative",
  "stock_low",
  "po_approval_requested",
  "po_drafted",
  "po_approved",
  "po_rejected",
  "warranty_ending",
  "vendor_document_expiring",
  "device_pending",
  "webhook_paused",
  "automation_paused",
];

/** The lowest role a kind is offered to; absent = everyone. */
export const KIND_MIN_ROLE: Readonly<Partial<Record<NotificationKind, Role>>> = {
  // Contracts §25: new requests go to the site's managers and admins.
  request_new: "manager",
  // Contracts §165.5: an operator's remark goes to the site's technicians, managers and admins.
  remark_new: "technician",
  // Contracts §166.2: a mechanic's «Seen» goes to the remark's writer, an operator or anyone.
  remark_seen: "operator",
  // Contracts §166.3: the same for a mechanic's quick fix on it.
  remark_fixed: "operator",
  // Contracts §36: stock alerts go to the site's managers and admins.
  stock_negative: "manager",
  stock_low: "manager",
  // Contracts §47: a pending device is every admin's.
  device_pending: "admin",
  // Contracts §73.1: the daily digest goes to the managers and admins of a site.
  daily_digest: "manager",
  // Contracts §78.4: a request for approval goes to the managers and admins of the site.
  wo_approval_requested: "manager",
  // Contracts §84.3: a warranty reminder goes to the managers and admins of the asset's site.
  warranty_ending: "manager",
  // Contracts §101.7: a vendor document reminder goes to the managers and admins of the site.
  vendor_document_expiring: "manager",
  // Contracts §110.2–110.3: purchase order notices go to the managers and admins of the site.
  po_approval_requested: "manager",
  po_drafted: "manager",
  // Contracts §114.1: the decision goes to whoever asked; technicians draft and submit POs.
  po_approved: "technician",
  po_rejected: "technician",
  // Contracts §116.11: a paused webhook is every admin's.
  webhook_paused: "admin",
  // Contracts §119.14: a rule that switched itself off is told to the org's administrators and its owner.
  automation_paused: "manager",
};

/** The switches `role` sees, in `KIND_ORDER`; a role still unknown sees the ones for everyone. */
export function kindsForRole(role: Role | null): NotificationKind[] {
  return KIND_ORDER.filter((kind) => {
    const min = KIND_MIN_ROLE[kind];
    return min === undefined || (role !== null && ROLES.indexOf(role) >= ROLES.indexOf(min));
  });
}

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === "string" && (NOTIFICATION_KINDS as readonly string[]).includes(value);
}

function createdAt(n: EditableState): number {
  const v = Number(n.fields.created_at);
  return Number.isFinite(v) ? v : 0;
}

/** Not opened yet. */
export function isUnread(n: EditableState): boolean {
  return n.fields.read_at == null;
}

/**
 * Contracts §46: the record the notification is about is soft-deleted in this replica. A record
 * the replica does not have at all (another site, not synced yet) is not "deleted".
 */
export function aboutDeletedRecord(store: ReadableStore | null, n: EditableState): boolean {
  const entity = n.fields.entity;
  const id = n.fields.entity_id;
  if (!store || typeof entity !== "string" || typeof id !== "string") return false;
  const target = store.get(entity, id);
  return target?.cls === "editable" && target.fields.deleted_at != null;
}

/** The signed-in person's notifications, newest first; those about deleted records left out. */
export function useNotifications(): EditableState[] {
  const { personId } = useSync();
  const rows = useLive("notification");
  const store = useStore();
  return useMemo(
    () =>
      rows
        .filter(
          (n) =>
            n.fields.person_id === personId &&
            isNotificationKind(n.fields.kind) &&
            !aboutDeletedRecord(store, n),
        )
        .sort((a, b) => createdAt(b) - createdAt(a) || b.entity_id.localeCompare(a.entity_id)),
    [rows, personId, store],
  );
}

/**
 * Contracts §139.5: the ids of the person's unread notifications in a store (outside React — the
 * background glue takes a snapshot before and after a round).
 */
export function unreadIdsOf(store: ReadableStore, personId: string | null): Set<string> {
  const out = new Set<string>();
  if (!personId) return out;
  for (const n of store.scan("notification")) {
    if (n.cls !== "editable" || n.fields.deleted_at != null) continue;
    if (n.fields.person_id !== personId || !isNotificationKind(n.fields.kind)) continue;
    if (!isUnread(n) || aboutDeletedRecord(store, n)) continue;
    out.add(n.entity_id);
  }
  return out;
}

/** The ids in `after` that `before` did not have — what a round brought in. */
export function newUnread(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const id of after) if (!before.has(id)) out.push(id);
  return out;
}

/**
 * The bell (contracts §175.4): the replica's unread rows, plus the ids the notification stream
 * handed this page that the replica holds in no state yet (`held` says so) — one count per id, so
 * a notification counts at once and the row arriving by the sync changes nothing.
 */
export function unreadCount(
  list: readonly EditableState[],
  streamed: readonly string[],
  held: (id: string) => boolean,
): number {
  return list.filter(isUnread).length + streamed.filter((id) => !held(id)).length;
}

export function useUnreadCount(): number {
  const list = useNotifications();
  const store = useStore();
  const streamed = useStreamedIds();
  return useMemo(
    () => unreadCount(list, streamed, (id) => store?.get("notification", id) !== undefined),
    [list, streamed, store],
  );
}

/**
 * The record a notification opens: a `part` one opens the part (contracts §36), an `asset` or
 * `location` one the record a mention hangs on, a `pair_request` one Settings → Devices
 * (contracts §47), a `site` one (the daily digest, contracts §73.1) the dashboard, a `person` one
 * (a certification reminder, contracts §87.2) the person's certificates.
 */
export function notificationHref(n: EditableState): string {
  const id = String(n.fields.entity_id ?? "");
  switch (n.fields.entity) {
    case "request":
      return `/requests/${id}`;
    case "part":
      return `/parts/${id}`;
    case "asset":
      return `/assets/${id}`;
    case "location":
      return `/locations/${id}`;
    case "pair_request":
      return "/settings/devices";
    case "site":
      return "/";
    // Contracts §87.2: a certification reminder opens the person's certificates.
    case "person":
      return `/certificates/${id}`;
    // Contracts §101.7: a vendor document reminder opens the vendor.
    case "vendor":
      return `/settings/vendors/${id}`;
    // Contracts §110.2–110.3, §114.1: a PO waiting for approval, decided, or drafted by the server.
    case "purchase_order":
      return `/purchase-orders/${id}`;
    // Contracts §116.11: a webhook that paused itself opens its page in Settings → Webhooks.
    case "webhook":
      return `/settings/webhooks/${id}`;
    // Contracts §119.14: a rule that switched itself off opens its page in Settings → Automations.
    case "automation":
      return `/settings/automations/${id}`;
    default:
      return `/work-orders/${id}`;
  }
}

function param(n: EditableState, key: string): string | null {
  const params = n.fields.params;
  if (!params || typeof params !== "object") return null;
  const v = (params as Record<string, unknown>)[key];
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (typeof v === "number") return String(v);
  return null;
}

/**
 * One line per notification in the reader's language. The server's Telegram bot and its emails
 * say the same: their table (`apps/server/src/sync/notify-texts.gen.ts`) is generated from these
 * sentences in the catalogs (`bun run i18n:notify-texts` after `i18n:extract`).
 */
export function useNotificationText(): (n: EditableState) => string {
  const { t, i18n } = useLingui();
  const contractorName = useCallback(
    (name: string) => t({ message: `${name} (contractor link)`, comment: "actor:contractor" }),
    [t],
  );
  return useCallback(
    (n: EditableState) => {
      const number = param(n, "number") ?? "—";
      const title = param(n, "title") ?? "";
      // Contracts §110.5: a contractor of a link is named as on the timeline; the server's
      // texts read the same sentence (`actor:contractor`).
      const byName = param(n, "by");
      const by =
        byName !== null && param(n, "by_kind") === "contractor" ? contractorName(byName) : byName;
      const reason = param(n, "reason");
      // Named like the param: the macro's placeholder is the variable's name, and the server's
      // texts table fills `{pm_number}`, `{stock}`, `{minimum}` and `{wo_number}`
      // (tools/notify-texts.ts).
      const pm_number = param(n, "pm_number");
      const stock = param(n, "stock");
      const minimum = param(n, "minimum");
      const wo_number = param(n, "wo_number");
      // Contracts §72.1: how many to order to reach the part's maximum.
      const reorder = param(n, "reorder");
      // Contracts §48: a failed checklist item's notice names the item and the asset.
      const item = param(n, "item");
      const asset = param(n, "asset");
      // Contracts §47: a pending device (`name`, `kind` → a word, `ip`) and a mention (`excerpt`).
      const name = param(n, "name") ?? "—";
      const deviceKind = param(n, "kind");
      // The words carry `device:<kind>`: the server's table renders the same ones.
      const device =
        deviceKind === "phone"
          ? t({ message: "phone", comment: "device:phone" })
          : deviceKind === "browser"
            ? t({ message: "browser", comment: "device:browser" })
            : deviceKind === "station"
              ? t({ message: "station", comment: "device:station" })
              : null;
      const excerpt = param(n, "excerpt");
      // Contracts §69.3: the team a work order was assigned to.
      const team = param(n, "team");
      // Contracts §73.1: the daily digest's site and its first three counts.
      const site = param(n, "site");
      const open = param(n, "open") ?? "0";
      const overdue = param(n, "overdue") ?? "0";
      const due_today = param(n, "due_today") ?? "0";
      // Contracts §78.4: what a manager decided (the server's variant key) and the note.
      const decision = param(n, "decision");
      // Contracts §84.3, §87.2: a warranty's or a certification's last day (the server sends
      // `YYYY-MM-DD`; the app writes it in the reader's language) and a certification's skill.
      // Contracts §119.6, §119.22: a rule's notice names the rule, which of its lines this is, the
      // minutes the record has waited, the work order's status now (in the words the PDF and the
      // webhooks use: the server's table renders the same) and the rule's note, filled on the server.
      const rule = param(n, "rule") ?? "—";
      const line = param(n, "line");
      const minutes = param(n, "minutes") ?? "0";
      const toStatus = param(n, "to");
      const to =
        toStatus === "open"
          ? t({ message: "Open", context: "pdf" })
          : toStatus === "in_progress"
            ? t({ message: "In progress", context: "pdf" })
            : toStatus === "on_hold"
              ? t({ message: "On hold", context: "pdf" })
              : toStatus === "done"
                ? t({ message: "Done", context: "pdf" })
                : toStatus === "closed"
                  ? t({ message: "Closed", context: "pdf" })
                  : toStatus;
      const note = param(n, "note");
      const skill = param(n, "skill") ?? "—";
      const untilRaw = param(n, "until");
      const until = untilRaw ? formatCalendarDate(untilRaw, i18n.locale) : "—";
      // Each sentence carries `comment: "notification:<kind>"`: `tools/notify-texts.ts` finds
      // them by it in the catalogs and gives the server's Telegram bot and emails the same text
      // (§32, §42). A kind may have several; the server takes the first whose placeholders all
      // have values. The switch is exhaustive: a new kind without a sentence fails to compile.
      const kind = n.fields.kind as NotificationKind;
      switch (kind) {
        case "wo_assigned":
          // Contracts §40: a helper's line names who added them (the assignee's carries no `by`).
          return by
            ? t({
                message: `${by} added you as a helper on ${number}: ${title}`,
                comment: "notification:wo_assigned",
              })
            : t({
                message: `${number} assigned to you: ${title}`,
                comment: "notification:wo_assigned",
              });
        // Contracts §69.3: a work order was assigned to a team of the person's.
        case "wo_team_assigned":
          return by && team
            ? t({
                message: `${by} assigned ${number} to your team ${team}: ${title}`,
                comment: "notification:wo_team_assigned",
              })
            : team
              ? t({
                  message: `${number} assigned to your team ${team}: ${title}`,
                  comment: "notification:wo_team_assigned",
                })
              : t({
                  message: `${number} assigned to your team: ${title}`,
                  comment: "notification:wo_team_assigned",
                });
        case "wo_done":
          // Contracts §110.5: a contractor who marked it done is named (staff are not).
          return by
            ? t({
                message: `${by} marked ${number} done: ${title}`,
                comment: "notification:wo_done",
              })
            : t({ message: `${number} is done: ${title}`, comment: "notification:wo_done" });
        case "wo_overdue":
          return t({
            message: `${number} is overdue: ${title}`,
            comment: "notification:wo_overdue",
          });
        case "wo_comment":
          return by
            ? t({
                message: `${by} commented on ${number}: ${title}`,
                comment: "notification:wo_comment",
              })
            : t({
                message: `New comment on ${number}: ${title}`,
                comment: "notification:wo_comment",
              });
        case "request_new":
          return t({
            message: `New request ${number}: ${title}`,
            comment: "notification:request_new",
          });
        // Contracts §165.5: an operator's remark, with the machine when it names one.
        case "remark_new": {
          // The placeholder is `{by}`, as the server fills it: a remark is always signed.
          const by = byName ?? "—";
          return asset
            ? t({
                message: `Remark from ${by} on ${asset}: ${title}`,
                comment: "notification:remark_new",
              })
            : t({
                message: `Remark from ${by}: ${title}`,
                comment: "notification:remark_new",
              });
        }
        // Contracts §166.2: a mechanic saw the writer's remark; one line per mechanic.
        case "remark_seen": {
          const by = byName ?? "—";
          return t({
            message: `${by} saw your remark: ${title}`,
            comment: "notification:remark_seen",
          });
        }
        // Contracts §166.3: a mechanic fixed the writer's remark; what they wrote or said follows.
        case "remark_fixed": {
          const by = byName ?? "—";
          const text = param(n, "text");
          return text
            ? t({
                message: `${by} fixed “${title}”: ${text}`,
                comment: "notification:remark_fixed",
              })
            : t({
                message: `${by} fixed “${title}”`,
                comment: "notification:remark_fixed",
              });
        }
        case "request_accepted":
          return t({
            message: `Your request ${number} was accepted: ${title}`,
            comment: "notification:request_accepted",
          });
        case "request_rejected":
          return reason
            ? t({
                message: `Your request ${number} was rejected: ${title} (${reason})`,
                comment: "notification:request_rejected",
              })
            : t({
                message: `Your request ${number} was rejected: ${title}`,
                comment: "notification:request_rejected",
              });
        case "pm_generated":
          return t({
            message: `Preventive work order ${number} for you: ${title}`,
            comment: "notification:pm_generated",
          });
        case "checklist_out_of_limits":
          // Contracts §48: a Fail on a pass/fail item that asks for a work order comes with
          // `reason: "failed"`; `[reason=failed]` in the comment makes the server's table say
          // the same (a variant keyed on the param's value, tools/notify-texts.ts).
          // Contracts §114.5: `by` is set only when the answer came through a contractor's link
          // (staff are not named): «Acme Electric (contractor link) reported …».
          if (reason === "failed" && item) {
            if (by) {
              return asset && pm_number
                ? t({
                    message: `${by} reported a failed checklist item: ${item} on ${asset} (${pm_number})`,
                    comment: "notification:checklist_out_of_limits[reason=failed]",
                  })
                : pm_number
                  ? t({
                      message: `${by} reported a failed checklist item: ${item} (${pm_number})`,
                      comment: "notification:checklist_out_of_limits[reason=failed]",
                    })
                  : t({
                      message: `${by} reported a failed checklist item: ${item} → ${number}`,
                      comment: "notification:checklist_out_of_limits[reason=failed]",
                    });
            }
            return asset && pm_number
              ? t({
                  message: `Checklist item failed: ${item} on ${asset} (${pm_number})`,
                  comment: "notification:checklist_out_of_limits[reason=failed]",
                })
              : pm_number
                ? t({
                    message: `Checklist item failed: ${item} (${pm_number})`,
                    comment: "notification:checklist_out_of_limits[reason=failed]",
                  })
                : t({
                    message: `Checklist item failed: ${item} → ${number}`,
                    comment: "notification:checklist_out_of_limits[reason=failed]",
                  });
          }
          if (by) {
            return pm_number
              ? t({
                  message: `${by} reported out of limits on ${pm_number}: ${title} → ${number}`,
                  comment: "notification:checklist_out_of_limits",
                })
              : t({
                  message: `${by} reported out of limits: ${title} → ${number}`,
                  comment: "notification:checklist_out_of_limits",
                });
          }
          return pm_number
            ? t({
                message: `Out of limits on ${pm_number}: ${title} → ${number}`,
                comment: "notification:checklist_out_of_limits",
              })
            : t({
                message: `Out of limits: ${title} → ${number}`,
                comment: "notification:checklist_out_of_limits",
              });
        // Contracts §36: the part's code is the number, its name the title. Contracts §76.1: an
        // org-wide part's notice names the site whose storeroom crossed (`site`).
        case "stock_negative":
          if (site && stock) {
            return wo_number
              ? t({
                  message: `Stock of ${number} ${title} at ${site} is ${stock} after ${wo_number}`,
                  comment: "notification:stock_negative",
                })
              : t({
                  message: `Stock of ${number} ${title} at ${site} is ${stock}`,
                  comment: "notification:stock_negative",
                });
          }
          return stock && wo_number
            ? t({
                message: `Stock of ${number} ${title} is ${stock} after ${wo_number}`,
                comment: "notification:stock_negative",
              })
            : stock
              ? t({
                  message: `Stock of ${number} ${title} is ${stock}`,
                  comment: "notification:stock_negative",
                })
              : t({
                  message: `Stock of ${number} ${title} is below zero`,
                  comment: "notification:stock_negative",
                });
        case "stock_low":
          // Contracts §72.1: with a maximum, how many to order to reach it.
          if (site && stock && minimum) {
            return reorder
              ? t({
                  message: `${number} ${title} is below its minimum at ${site}: ${stock} of ${minimum} in stock. Order ${reorder} to reach the maximum.`,
                  comment: "notification:stock_low",
                })
              : t({
                  message: `${number} ${title} is below its minimum at ${site}: ${stock} of ${minimum} in stock`,
                  comment: "notification:stock_low",
                });
          }
          return stock && minimum && reorder
            ? t({
                message: `${number} ${title} is below its minimum: ${stock} of ${minimum} in stock. Order ${reorder} to reach the maximum.`,
                comment: "notification:stock_low",
              })
            : stock && minimum
              ? t({
                  message: `${number} ${title} is below its minimum: ${stock} of ${minimum} in stock`,
                  comment: "notification:stock_low",
                })
              : stock
                ? t({
                    message: `${number} ${title} is below its minimum: ${stock} left`,
                    comment: "notification:stock_low",
                  })
                : t({
                    message: `${number} ${title} is below its minimum`,
                    comment: "notification:stock_low",
                  });
        // Contracts §47: a device asked for access; the tap opens Settings → Devices.
        case "device_pending":
          return device
            ? t({
                message: `New device asks for access: ${name} (${device})`,
                comment: "notification:device_pending",
              })
            : t({
                message: `New device asks for access: ${name}`,
                comment: "notification:device_pending",
              });
        // Contracts §47: someone wrote `@Name` in a comment on a record the person can read.
        case "mention":
          return by && excerpt
            ? t({
                message: `${by} mentioned you in ${number}: ${excerpt}`,
                comment: "notification:mention",
              })
            : by
              ? t({
                  message: `${by} mentioned you in ${number}: ${title}`,
                  comment: "notification:mention",
                })
              : t({
                  message: `You were mentioned in ${number}: ${title}`,
                  comment: "notification:mention",
                });
        // Contracts §73.1: the counts of a site at 07:00; the page lists the rest with links.
        // Contracts §78.4: someone asks to approve a work order (the site's managers and admins).
        case "wo_approval_requested":
          return by
            ? t({
                message: `${by} asks to approve ${number}: ${title}`,
                comment: "notification:wo_approval_requested",
              })
            : t({
                message: `Approval asked for ${number}: ${title}`,
                comment: "notification:wo_approval_requested",
              });
        // Contracts §78.4: the decision, for the asker and the assignee; the server picks the
        // sentence by `decision` (`[decision=approved]`, `[decision=rejected]`).
        case "wo_approval_decided":
          if (decision === "approved") {
            return by
              ? t({
                  message: `${by} approved ${number}: ${title}`,
                  comment: "notification:wo_approval_decided[decision=approved]",
                })
              : t({
                  message: `${number} is approved: ${title}`,
                  comment: "notification:wo_approval_decided[decision=approved]",
                });
          }
          if (decision === "rejected") {
            return by && reason
              ? t({
                  message: `${by} rejected ${number}: ${title} (${reason})`,
                  comment: "notification:wo_approval_decided[decision=rejected]",
                })
              : reason
                ? t({
                    message: `${number} is rejected: ${title} (${reason})`,
                    comment: "notification:wo_approval_decided[decision=rejected]",
                  })
                : t({
                    message: `${number} is rejected: ${title}`,
                    comment: "notification:wo_approval_decided[decision=rejected]",
                  });
          }
          return t({
            message: `Approval decided for ${number}: ${title}`,
            comment: "notification:wo_approval_decided",
          });
        case "daily_digest":
          return site
            ? t({
                message: `Daily digest for ${site}: ${overdue} overdue, ${due_today} due today, ${open} open`,
                comment: "notification:daily_digest",
              })
            : t({
                message: `Daily digest: ${overdue} overdue, ${due_today} due today, ${open} open`,
                comment: "notification:daily_digest",
              });
        // Contracts §84.3: an asset's warranty ends within 30 days.
        case "warranty_ending": {
          if (!asset) {
            return t`A warranty ends on ${until}`;
          }
          return param(n, "number")
            ? t({
                message: `Warranty of ${number} ${asset} ends on ${until}`,
                comment: "notification:warranty_ending",
              })
            : t({
                message: `Warranty of ${asset} ends on ${until}`,
                comment: "notification:warranty_ending",
              });
        }
        // Contracts §87.2: the person's own line names no one; their managers' names the person.
        case "certification_expiring":
          return param(n, "name")
            ? t({
                message: `${name}'s ${skill} certificate expires on ${until}`,
                comment: "notification:certification_expiring",
              })
            : t({
                message: `Your ${skill} certificate expires on ${until}`,
                comment: "notification:certification_expiring",
              });
        // Contracts §101.7: a vendor's document ends within 30 days.
        case "vendor_document_expiring": {
          const vendor = param(n, "vendor") ?? "—";
          const document = param(n, "document") ?? "—";
          return t({
            message: `${document} of ${vendor} expires on ${until}`,
            comment: "notification:vendor_document_expiring",
          });
        }
        // Contracts §110.2: a purchase order waits for the approval of the site's managers.
        case "po_approval_requested": {
          const vendor = param(n, "vendor");
          return by && vendor
            ? t({
                message: `${by} asks to approve ${number} for ${vendor}`,
                comment: "notification:po_approval_requested",
              })
            : vendor
              ? t({
                  message: `${number} for ${vendor} is waiting for approval`,
                  comment: "notification:po_approval_requested",
                })
              : t({
                  message: `${number} is waiting for approval`,
                  comment: "notification:po_approval_requested",
                });
        }
        // Contracts §114.1: a manager approved the purchase order the person asked about.
        case "po_approved": {
          const vendor = param(n, "vendor");
          return by && vendor
            ? t({
                message: `${by} approved ${number} for ${vendor}`,
                comment: "notification:po_approved",
              })
            : vendor
              ? t({
                  message: `${number} for ${vendor} was approved`,
                  comment: "notification:po_approved",
                })
              : t({ message: `${number} was approved`, comment: "notification:po_approved" });
        }
        // Contracts §114.1: a manager rejected it; the note travels as `reason`.
        case "po_rejected": {
          const vendor = param(n, "vendor");
          if (by && vendor) {
            return reason
              ? t({
                  message: `${by} rejected ${number} for ${vendor}: ${reason}`,
                  comment: "notification:po_rejected",
                })
              : t({
                  message: `${by} rejected ${number} for ${vendor}`,
                  comment: "notification:po_rejected",
                });
          }
          return vendor
            ? t({
                message: `${number} for ${vendor} was rejected`,
                comment: "notification:po_rejected",
              })
            : t({ message: `${number} was rejected`, comment: "notification:po_rejected" });
        }
        // Contracts §110.3: the server drafted a purchase order below minimum.
        case "po_drafted": {
          const vendor = param(n, "vendor");
          return vendor
            ? t({
                message: `The server drafted ${number} for ${vendor}`,
                comment: "notification:po_drafted",
              })
            : t({ message: `The server drafted ${number}`, comment: "notification:po_drafted" });
        }
        // Contracts §110.4: a tool is past its due-back time; the leads' line names the holder.
        case "tool_overdue": {
          // `name` is the holder (only in the leads' copies); a tool without a code has no number.
          const code = param(n, "number");
          if (param(n, "name")) {
            return code
              ? t({
                  message: `Tool ${number} ${title} is overdue: ${name} has it`,
                  comment: "notification:tool_overdue",
                })
              : t({
                  message: `Tool ${title} is overdue: ${name} has it`,
                  comment: "notification:tool_overdue",
                });
          }
          return code
            ? t({
                message: `Tool ${number} ${title} is overdue: please check it in`,
                comment: "notification:tool_overdue",
              })
            : t({
                message: `Tool ${title} is overdue: please check it in`,
                comment: "notification:tool_overdue",
              });
        }
        // Contracts §116.11: a webhook paused itself after its deliveries kept failing (admins).
        case "webhook_paused":
          return t({
            message: `Webhook ${name} was paused: its deliveries keep failing`,
            comment: "notification:webhook_paused",
          });
        // Contracts §119.6, §119.22: a rule named the person. One sentence per line of the rule's
        // trigger (`[line=…]`, the server's table reads the same variants), first with the rule's
        // note after « — », then without; the base lines are the fallback for a line this build
        // does not know, a status word it lacks or an asset a stop did not carry.
        case "automation_notice": {
          switch (line) {
            case "request_created":
              return note
                ? t({
                    message: `${rule}: new request ${number}: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=request_created]",
                  })
                : t({
                    message: `${rule}: new request ${number}: ${title}`,
                    comment: "notification:automation_notice[line=request_created]",
                  });
            case "work_order_created":
              return note
                ? t({
                    message: `${rule}: new work order ${number}: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=work_order_created]",
                  })
                : t({
                    message: `${rule}: new work order ${number}: ${title}`,
                    comment: "notification:automation_notice[line=work_order_created]",
                  });
            case "work_order_status_changed":
              if (to) {
                return note
                  ? t({
                      message: `${rule}: ${number} ${title} is now ${to} — ${note}`,
                      comment: "notification:automation_notice[line=work_order_status_changed]",
                    })
                  : t({
                      message: `${rule}: ${number} ${title} is now ${to}`,
                      comment: "notification:automation_notice[line=work_order_status_changed]",
                    });
              }
              break;
            case "work_order_done":
              return note
                ? t({
                    message: `${rule}: ${number} is done: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=work_order_done]",
                  })
                : t({
                    message: `${rule}: ${number} is done: ${title}`,
                    comment: "notification:automation_notice[line=work_order_done]",
                  });
            case "downtime_started":
              if (asset) {
                return note
                  ? t({
                      message: `${rule}: ${asset} stopped — ${note}`,
                      comment: "notification:automation_notice[line=downtime_started]",
                    })
                  : t({
                      message: `${rule}: ${asset} stopped`,
                      comment: "notification:automation_notice[line=downtime_started]",
                    });
              }
              break;
            case "downtime_ended":
              if (asset) {
                return note
                  ? t({
                      message: `${rule}: ${asset} is running again — ${note}`,
                      comment: "notification:automation_notice[line=downtime_ended]",
                    })
                  : t({
                      message: `${rule}: ${asset} is running again`,
                      comment: "notification:automation_notice[line=downtime_ended]",
                    });
              }
              break;
            case "part_below_min":
              return note
                ? t({
                    message: `${rule}: ${title} is below its minimum — ${note}`,
                    comment: "notification:automation_notice[line=part_below_min]",
                  })
                : t({
                    message: `${rule}: ${title} is below its minimum`,
                    comment: "notification:automation_notice[line=part_below_min]",
                  });
            case "request_new":
              return note
                ? t({
                    message: `${rule}: request ${number} has waited ${minutes} min: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=request_new]",
                  })
                : t({
                    message: `${rule}: request ${number} has waited ${minutes} min: ${title}`,
                    comment: "notification:automation_notice[line=request_new]",
                  });
            case "work_order_unassigned":
              return note
                ? t({
                    message: `${rule}: ${number} has had no assignee for ${minutes} min: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=work_order_unassigned]",
                  })
                : t({
                    message: `${rule}: ${number} has had no assignee for ${minutes} min: ${title}`,
                    comment: "notification:automation_notice[line=work_order_unassigned]",
                  });
            case "work_order_not_started":
              return note
                ? t({
                    message: `${rule}: ${number} has not been started for ${minutes} min: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=work_order_not_started]",
                  })
                : t({
                    message: `${rule}: ${number} has not been started for ${minutes} min: ${title}`,
                    comment: "notification:automation_notice[line=work_order_not_started]",
                  });
            case "work_order_on_hold":
              return note
                ? t({
                    message: `${rule}: ${number} has been on hold for ${minutes} min: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=work_order_on_hold]",
                  })
                : t({
                    message: `${rule}: ${number} has been on hold for ${minutes} min: ${title}`,
                    comment: "notification:automation_notice[line=work_order_on_hold]",
                  });
            case "work_order_overdue":
              return note
                ? t({
                    message: `${rule}: ${number} is ${minutes} min past due: ${title} — ${note}`,
                    comment: "notification:automation_notice[line=work_order_overdue]",
                  })
                : t({
                    message: `${rule}: ${number} is ${minutes} min past due: ${title}`,
                    comment: "notification:automation_notice[line=work_order_overdue]",
                  });
            case "downtime_running":
              if (asset) {
                return note
                  ? t({
                      message: `${rule}: ${asset} has been down for ${minutes} min — ${note}`,
                      comment: "notification:automation_notice[line=downtime_running]",
                    })
                  : t({
                      message: `${rule}: ${asset} has been down for ${minutes} min`,
                      comment: "notification:automation_notice[line=downtime_running]",
                    });
              }
              break;
            case "purchase_order_submitted":
              return note
                ? t({
                    message: `${rule}: ${number} has waited ${minutes} min for approval — ${note}`,
                    comment: "notification:automation_notice[line=purchase_order_submitted]",
                  })
                : t({
                    message: `${rule}: ${number} has waited ${minutes} min for approval`,
                    comment: "notification:automation_notice[line=purchase_order_submitted]",
                  });
            default:
              break;
          }
          return param(n, "number")
            ? t({
                message: `${rule}: ${number} ${title}`,
                comment: "notification:automation_notice",
              })
            : t({ message: `${rule}: ${title}`, comment: "notification:automation_notice" });
        }
        // Contracts §119.14, §119.22: a rule switched itself off; the reason is the variant.
        case "automation_paused":
          switch (reason) {
            case "failing":
              return t({
                message: `Rule ${name} was switched off: its actions kept failing`,
                comment: "notification:automation_paused[reason=failing]",
              });
            case "flood":
              return t({
                message: `Rule ${name} was switched off: it fired too often`,
                comment: "notification:automation_paused[reason=flood]",
              });
            case "owner":
              return t({
                message: `Rule ${name} was switched off: the person who saved it can no longer make these changes`,
                comment: "notification:automation_paused[reason=owner]",
              });
            default:
              return t({
                message: `Rule ${name} was switched off`,
                comment: "notification:automation_paused",
              });
          }
        default: {
          const unknown: never = kind;
          return String(unknown);
        }
      }
    },
    [t, i18n.locale, contractorName],
  );
}

/** What each kind is, for the per-kind switches of My notifications. */
export function useNotificationKindLabels(): Record<NotificationKind, string> {
  const { t } = useLingui();
  return {
    wo_assigned: t`A work order is assigned to me`,
    wo_team_assigned: t`A work order is assigned to my team`,
    pm_generated: t`A preventive work order is generated for me`,
    wo_comment: t`Someone comments on my work order`,
    wo_overdue: t`A work order I am responsible for is overdue`,
    wo_done: t`A work order I created or asked for is done`,
    request_new: t`A new request is reported in my site`,
    remark_new: t`An operator tells the mechanic something in my site`,
    remark_seen: t`A mechanic has seen my remark`,
    remark_fixed: t`A mechanic has fixed my remark`,
    request_accepted: t`My request is accepted`,
    request_rejected: t`My request is rejected`,
    checklist_out_of_limits: t`A checklist reading in my site is out of limits`,
    stock_negative: t`A part's stock in my site goes below zero`,
    stock_low: t`A part in my site falls below its minimum`,
    device_pending: t`A device asks for access`,
    mention: t`Someone mentions me in a comment`,
    daily_digest: t`The daily digest of my sites at 7:00`,
    wo_approval_requested: t`Someone asks to approve a work order in my site`,
    wo_approval_decided: t`A work order I asked about is approved or rejected`,
    warranty_ending: t`An asset's warranty in my site ends within 30 days`,
    certification_expiring: t`A certificate of mine or of my site's people expires within 30 days`,
    vendor_document_expiring: t`A vendor's document in my site expires within 30 days`,
    po_approval_requested: t`A purchase order in my site waits for approval`,
    po_drafted: t`The server drafts a purchase order in my site`,
    po_approved: t`A purchase order I submitted is approved`,
    po_rejected: t`A purchase order I submitted is rejected`,
    tool_overdue: t`A tool I hold, or one of my site's, is overdue`,
    webhook_paused: t`A webhook pauses because its deliveries keep failing`,
    automation_notice: t`An automation rule names me`,
    automation_paused: t`An automation rule switches itself off`,
  };
}

/** Marking read: one `read_at` update per notification, through the sync queue. */
export function useMarkRead(): {
  markRead(n: EditableState): Promise<void>;
  markAllRead(list: readonly EditableState[]): Promise<void>;
} {
  const sync = useSync();
  const now = useCallback(() => Date.now() + sync.clockOffsetMs, [sync.clockOffsetMs]);
  const markRead = useCallback(
    async (n: EditableState) => {
      if (!isUnread(n)) return;
      await sync.write({
        entity: "notification",
        entity_id: n.entity_id,
        kind: "update",
        payload: { read_at: now() },
      });
    },
    [sync, now],
  );
  const markAllRead = useCallback(
    async (list: readonly EditableState[]) => {
      const at = now();
      for (const n of list) {
        if (!isUnread(n)) continue;
        await sync.write({
          entity: "notification",
          entity_id: n.entity_id,
          kind: "update",
          payload: { read_at: at },
        });
      }
    },
    [sync, now],
  );
  return { markRead, markAllRead };
}
