// `/sync` → Needs attention (plan 5.2, 5.10; contracts §20, §60.3): what the server refused, one
// card per change in people's words — the record («WO-11 · Guard gap check on Sealer 1»), the
// change («Start») and the reason («Not saved: Ann Admin already marked it Done at 7:11 PM.») —
// with Retry (a form over the payload, contracts §20; "Edit as JSON" keeps the phase-1 editor),
// Open work order, Details (the raw op and the server's reason, for support) and Discard, which
// asks once. A refused transition row and its refused status change are one card (§60.2): Discard
// drops both, a retried status change drops the old row (its from/to no longer hold). Contracts
// §106.4: below them, «Tools out twice» — a tool two people checked out offline, both facts kept,
// a card for the later checkout's holder and author (`ToolConflicts.tsx`).
//
// Cards at every width (a list, not a table: a phone at 375 px never scrolls sideways); above
// 640 px the actions sit beside the words.

import { Trans, useLingui } from "@lingui/react/macro";
import type { AttentionItem, Payload } from "@lkup/sync";
import { Button } from "@lkup/ui";
import { type ReactNode, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { type AttentionGroup, groupAttention, useAttentionWords } from "../lib/attention-words.tsx";
import { useSync } from "../sync/context.tsx";
import { useStore } from "../sync/replica.ts";
import { hasRetryForm, RetryForm } from "./RetryForm.tsx";
import { ToolConflicts, useToolConflicts } from "./ToolConflicts.tsx";

/** Payload without the `_`-prefixed op metadata (`_base`), for display and editing. */
function visiblePayload(payload: Payload): Payload {
  const out: Payload = {};
  for (const [k, v] of Object.entries(payload)) if (!k.startsWith("_")) out[k] = v;
  return out;
}

/** What the retry editor starts from: the fields minus the stamps a resend gets afresh. */
function editablePayload(payload: Payload): Payload {
  const { updated_at: _updated, at: _at, ...rest } = visiblePayload(payload);
  return rest;
}

type Panel = "details" | "retry" | "discard";

export function AttentionList() {
  const { t } = useLingui();
  const sync = useSync();
  const store = useStore();
  const words = useAttentionWords();
  const items = sync.node?.attention() ?? [];
  const groups = groupAttention(items);
  // Contracts §106.4: a tool checked out twice offline — both facts kept, a card for the second.
  const toolConflicts = useToolConflicts();
  const [open, setOpen] = useState<{ key: string; panel: Panel } | null>(null);
  const [retryAs, setRetryAs] = useState<"form" | "json">("form");

  const toggle = (key: string, panel: Panel) =>
    setOpen((o) => (o?.key === key && o.panel === panel ? null : { key, panel }));

  /** Retry sends the fixed status change; the row refused with it goes (§60.2). */
  async function retry(group: AttentionGroup, payload: Payload): Promise<void> {
    await sync.retry(group.main.op.op_id, payload);
    for (const other of group.items.slice(1)) await sync.discard(other.op.op_id);
    setOpen(null);
  }

  async function discard(group: AttentionGroup): Promise<void> {
    for (const item of group.items) await sync.discard(item.op.op_id);
    setOpen(null);
  }

  return (
    <section className="attention" aria-labelledby="attention-title">
      <h2 id="attention-title" className="attention__title">
        <Trans>Needs attention</Trans>
      </h2>
      <p className="attention__lead ui-muted">
        <Trans>
          Changes the server refused. Fix and retry, or discard them; nothing is dropped silently.
        </Trans>
      </p>
      {groups.length === 0 && toolConflicts.length === 0 ? (
        <p className="attention__empty ui-muted" data-testid="attention-empty">
          <Trans>Nothing needs attention.</Trans>
        </p>
      ) : groups.length === 0 ? null : (
        <ul className="attention-list" aria-label={t`Needs attention`}>
          {groups.map((group) => {
            const key = group.main.op.op_id;
            const panel = open?.key === key ? open.panel : null;
            return (
              <AttentionCard
                key={key}
                group={group}
                words={words(group, store)}
                panel={panel}
                onDetails={() => toggle(key, "details")}
                onRetry={() => {
                  setRetryAs(hasRetryForm(group.main) ? "form" : "json");
                  toggle(key, "retry");
                }}
                onDiscard={() => toggle(key, "discard")}
              >
                {panel === "details" ? (
                  <AttentionDetail group={group} onClose={() => setOpen(null)} />
                ) : panel === "retry" && retryAs === "form" ? (
                  <RetryForm
                    item={group.main}
                    onCancel={() => setOpen(null)}
                    onJson={() => setRetryAs("json")}
                    onSend={(payload) => retry(group, payload)}
                  />
                ) : panel === "retry" ? (
                  <RetryEditor
                    item={group.main}
                    onCancel={() => setOpen(null)}
                    onForm={hasRetryForm(group.main) ? () => setRetryAs("form") : undefined}
                    onSend={(payload) => retry(group, payload)}
                  />
                ) : panel === "discard" ? (
                  <section className="attention__panel" aria-label={t`Discard change`}>
                    <p>
                      <Trans>
                        Discard this change? The server never applied it, and it will not be sent
                        again.
                      </Trans>
                    </p>
                    <div className="attention__panel-actions">
                      <Button variant="danger" onClick={() => void discard(group)}>
                        <Trans>Discard change</Trans>
                      </Button>
                      <Button onClick={() => setOpen(null)}>
                        <Trans>Keep it</Trans>
                      </Button>
                    </div>
                  </section>
                ) : null}
              </AttentionCard>
            );
          })}
        </ul>
      )}
      <ToolConflicts />
    </section>
  );
}

function AttentionCard({
  group,
  words,
  panel,
  onDetails,
  onRetry,
  onDiscard,
  children,
}: {
  group: AttentionGroup;
  words: ReturnType<ReturnType<typeof useAttentionWords>>;
  panel: Panel | null;
  onDetails: () => void;
  onRetry: () => void;
  onDiscard: () => void;
  children: ReactNode;
}) {
  return (
    <li
      className="attention-card"
      data-testid="attention-card"
      data-op-ids={group.items.map((i) => i.op.op_id).join(" ")}
    >
      <div className="attention-card__words">
        <p className="attention-card__record" data-testid="attention-record">
          {words.record}
        </p>
        <p className="attention-card__change" data-testid="attention-change">
          {words.change}
        </p>
        <p className="attention-card__reason" data-testid="attention-reason">
          <strong>
            <Trans>Not saved:</Trans>
          </strong>{" "}
          {words.reason}
        </p>
      </div>
      <div className="attention-card__actions">
        <Button size="sm" onClick={onRetry} aria-expanded={panel === "retry"}>
          <Trans>Retry</Trans>
        </Button>
        {words.workOrderId ? (
          <Link
            to={`/work-orders/${words.workOrderId}`}
            className="ui-btn ui-btn--secondary ui-btn--sm"
          >
            <Trans>Open work order</Trans>
          </Link>
        ) : null}
        <Button size="sm" onClick={onDetails} aria-expanded={panel === "details"}>
          <Trans>Details</Trans>
        </Button>
        <Button size="sm" variant="danger" onClick={onDiscard}>
          <Trans>Discard</Trans>
        </Button>
      </div>
      {children ? <div className="attention-card__panel">{children}</div> : null}
    </li>
  );
}

/** The raw ops behind a card, for support: reasons, ids, the server's sequence, the JSON. */
function AttentionDetail({ group, onClose }: { group: AttentionGroup; onClose: () => void }) {
  const { t } = useLingui();
  return (
    <section
      className="attention__panel"
      aria-label={t`Change details`}
      data-testid="attention-detail"
    >
      {group.items.map((item) => (
        <div key={item.op.op_id} className="attention__op">
          <dl className="attention__facts">
            <dt>{t`Reason`}</dt>
            <dd className="ui-mono">{item.reason}</dd>
            <dt>{t`Record`}</dt>
            <dd className="ui-mono">
              {item.op.entity} / {item.op.entity_id}
            </dd>
            <dt>{t`Operation`}</dt>
            <dd className="ui-mono">
              {item.op.kind} · {item.op.op_id}
            </dd>
            <dt>{t`Server sequence`}</dt>
            <dd className="ui-mono">{item.receipt ? `#${item.receipt.server_seq}` : "—"}</dd>
          </dl>
          <pre className="attention__json">
            {JSON.stringify(visiblePayload(item.op.payload), null, 2)}
          </pre>
        </div>
      ))}
      <div className="attention__panel-actions">
        <Button onClick={onClose}>
          <Trans>Close</Trans>
        </Button>
      </div>
    </section>
  );
}

function RetryEditor({
  item,
  onCancel,
  onForm,
  onSend,
}: {
  item: AttentionItem;
  onCancel: () => void;
  /** Back to the form (when the entity has a payload schema). */
  onForm?: () => void;
  onSend: (payload: Payload) => Promise<void>;
}) {
  const { t } = useLingui();
  const initial = useMemo(
    () => JSON.stringify(editablePayload(item.op.payload), null, 2),
    [item.op.payload],
  );
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  async function send(): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      setError(t`The payload must be valid JSON.`);
      return;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      setError(t`The payload must be a JSON object.`);
      return;
    }
    setBusy(true);
    try {
      await onSend(payload as Payload);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="attention__panel" aria-label={t`Retry change`} data-testid="retry-editor">
      <p className="ui-muted">
        <Trans>Edit the fields and send again. The server refused: {item.reason}</Trans>
      </p>
      <label className="ui-field__label" htmlFor={id}>
        {t`Payload (JSON)`}
      </label>
      <textarea
        id={id}
        className="ui-control ui-textarea ui-mono attention__editor"
        rows={8}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        spellCheck={false}
      />
      {error ? (
        <div className="ui-field__error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="attention__panel-actions">
        <Button variant="primary" onClick={() => void send()} disabled={busy}>
          <Trans>Send again</Trans>
        </Button>
        {onForm ? (
          <Button onClick={onForm} disabled={busy}>
            <Trans>Edit as a form</Trans>
          </Button>
        ) : null}
        <Button onClick={onCancel} disabled={busy}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </section>
  );
}
