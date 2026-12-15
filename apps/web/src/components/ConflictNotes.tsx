// The Sync conflicts section of a record's page (contracts §45 item 8): the per-field LWW
// losses the merge noted for this record — `EntityStore.conflictNotes` (packages/sync/merge.ts:
// two writes to one field within 24 h, one of them made without seeing the other) — as "field,
// kept value, discarded value, who and when", for technicians and up. Read through the store of
// the sync context; nothing is persisted, so the section says "Kept until this app restarts"
// (decision 5 of Part VIII). Nothing is rendered when there is no note. Who: the op's actor from
// what this node holds — others' confirmed ops, the person's own ops — else the op id.

import { Trans, useLingui } from "@lingui/react/macro";
import type { PersistentClientNode } from "@lkup/db-client";
import type { ConflictNote } from "@lkup/sync";
import { useMemo } from "react";
import { usePersonNames } from "../lib/work-orders.tsx";
import { atLeast, formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { useRole, useStore } from "../sync/replica.ts";

/** The actor of an op this node holds — others' confirmed ops or the person's own — else null. */
export function actorOfOp(node: PersistentClientNode | null, opId: string): string | null {
  if (!node) return null;
  const held = node.node.replicaHeld.get(opId);
  if (held) return held.op.actor_id;
  for (const box of node.node.outboxes.values()) {
    const confirmed = box.confirmed.get(opId);
    if (confirmed) return confirmed.op.actor_id;
    const pending = box.pending.get(opId);
    if (pending) return pending.actor_id;
  }
  return null;
}

/** A field value as one line: text as is, nothing as a dash, anything else as JSON. */
export function conflictValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function ConflictNotes({ entity, entityId }: { entity: string; entityId: string }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const role = useRole();
  const store = useStore();
  const people = usePersonNames();
  const notes = useMemo<ConflictNote[]>(
    () =>
      store
        ? store.conflictNotes
            .filter((n) => n.entity === entity && n.entity_id === entityId)
            .sort((a, b) => b.at - a.at)
        : [],
    [store, entity, entityId],
  );
  if (notes.length === 0 || !atLeast(role, "technician")) return null;
  const who = (opId: string): string => {
    const actor = actorOfOp(sync.node, opId);
    return actor ? (people.get(actor) ?? actor) : t`someone`;
  };
  return (
    <section
      className="wo__section conflicts"
      aria-labelledby="conflicts-title"
      data-testid="conflict-notes"
    >
      <h2 id="conflicts-title" className="wo__section-title">
        <Trans>Sync conflicts</Trans>
      </h2>
      <p className="ui-muted wo__desc">
        <Trans>
          Two devices changed the same field without seeing each other; the later change was kept.
          Kept until this app restarts.
        </Trans>
      </p>
      <ul className="conflicts__list">
        {notes.map((n) => (
          <li
            key={`${n.field}/${n.losing_op_id}/${n.winning_op_id}`}
            className="conflicts__item"
            data-testid="conflict-note"
            data-field={n.field}
          >
            <span className="ui-mono conflicts__field">{n.field}</span>
            <span className="conflicts__values">
              <Trans>
                Kept <b data-testid="conflict-kept">{conflictValue(n.winning_value)}</b> (
                {who(n.winning_op_id)}); discarded{" "}
                <s data-testid="conflict-discarded">{conflictValue(n.losing_value)}</s> (
                {who(n.losing_op_id)})
              </Trans>
            </span>
            <span className="ui-muted conflicts__when">{formatDateTime(n.at, i18n.locale)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
