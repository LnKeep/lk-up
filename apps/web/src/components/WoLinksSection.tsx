// Links of a work order (contracts §97.2): the **Links** section — each linked work order's number,
// title and status with what it is to this one (parent, child, duplicate, related; the §45
// follow-ups as related, read from `source_work_order_id` without a row) and **Unlink** for its
// author or a manager; a parent's progress over its children («3 of 5 done»); **Link…** — a
// dialog that searches the work orders on this device by number or title and links with a kind,
// after the authority's own judgement (`linkRefusal`) and the matrix. The banner «Duplicate of
// WO-12» with **Close as duplicate** (status done with the action «Duplicate of WO-12», one
// `writeMany`, `closeAsDuplicateWrites`) is `WoDuplicateBanner`, above the facts.

import { Trans, useLingui } from "@lingui/react/macro";
import { closeAsDuplicateWrites, type EditableState } from "@lkup/sync";
import { Button, Dialog, Field, Input, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  LINK_CHOICES,
  type LinkChoice,
  type LinkRow,
  linkCandidates,
  linkProblem,
  linkWrite,
  mayLinkFrom,
  mayUnlink,
  unlinkWrite,
  useLinkLines,
  useLinkProblemWords,
  type WoLinks,
} from "../lib/wo-links.ts";
import { isOpenWork, mayUpdateWorkOrder, statusOf, WoStatusBadge } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useStore } from "../sync/replica.ts";

/** The other work order's number, or a short form of its id when it has none yet. */
function numberOf(state: EditableState | undefined, id: string): string {
  return fieldString(state, "number") ?? `…${id.slice(-6)}`;
}

/**
 * «Duplicate of WO-12» above the facts of a work order marked as a duplicate, with Close as
 * duplicate while it is open work and the person may finish it.
 */
export function WoDuplicateBanner({ wo, links }: { wo: EditableState; links: WoLinks }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const row = links.rows.find((r) => r.role === "duplicate_of");
  if (!row) return null;
  const original = numberOf(row.state, row.other);
  const status = statusOf(wo);
  const mayClose = isOpenWork(status) && mayUpdateWorkOrder(actor, wo.fields, { status: "done" });

  async function close(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(
        closeAsDuplicateWrites({
          workOrderId: wo.entity_id,
          status,
          action: t`Duplicate of ${original}`,
          personId: sync.personId,
          now: Date.now(),
          clearReasonDef: wo.fields.hold_reason_def_id != null,
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wo-links__banner" role="note" data-testid="wo-duplicate-banner">
      <p className="wo-links__banner-text">
        <Trans>
          Duplicate of <Link to={`/work-orders/${row.other}`}>{original}</Link>
        </Trans>
      </p>
      {mayClose ? (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void close()}
          data-testid="wo-close-duplicate"
        >
          <Trans>Close as duplicate</Trans>
        </Button>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </div>
  );
}

/** The Links section; nothing when there is no link and the person may not link. */
export function WoLinksSection({ wo, links }: { wo: EditableState; links: WoLinks }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mayLink = mayLinkFrom(actor, store, wo);
  if (links.rows.length === 0 && !mayLink) return null;

  const roleText: Record<LinkRow["role"], string> = {
    parent: t`Parent`,
    child: t`Child`,
    duplicate_of: t`Duplicate of`,
    duplicate: t`Duplicate`,
    related: t`Related`,
    follow_up: t`Follow-up`,
    source: t`Created from`,
  };
  const { done, total } = links.progress;

  async function unlink(row: LinkRow): Promise<void> {
    if (busy || !row.link) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write(unlinkWrite(row.link, store));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="wo__section wo-links"
      aria-labelledby="wo-links-title"
      data-testid="wo-links"
    >
      <h2 id="wo-links-title" className="wo__section-title">
        <Trans>Links</Trans>
      </h2>
      {total > 0 ? (
        <p className="wo__desc" data-testid="wo-children-progress">
          <Trans>
            {done} of {total} done
          </Trans>
        </p>
      ) : null}
      {links.rows.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>Not linked to other work orders.</Trans>
        </p>
      ) : (
        <ul className="wo-links__list">
          {links.rows.map((row) => (
            <li
              key={row.link?.id ?? `${row.role}:${row.other}`}
              className="wo-links__row"
              data-testid="wo-link"
              data-role={row.role}
            >
              <span className="wo-links__role">{roleText[row.role]}</span>
              <Link to={`/work-orders/${row.other}`} className="ui-mono wo-links__number">
                {numberOf(row.state, row.other)}
              </Link>
              <span className="wo-links__title">{fieldString(row.state, "title") ?? ""}</span>
              {row.state ? <WoStatusBadge status={statusOf(row.state)} /> : null}
              {row.link && mayUnlink(actor, store, row.link) ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void unlink(row)}
                  data-testid="wo-unlink"
                >
                  <Trans>Unlink</Trans>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {mayLink ? (
        <div className="wo__buttons">
          <Button onClick={() => setOpen(true)} data-testid="wo-link-open">
            <Trans>Link…</Trans>
          </Button>
          {isOpenWork(statusOf(wo)) ? (
            // The new work order form, prefilled from this one; saving also writes the link.
            <Link
              to={`/work-orders/new?parent=${wo.entity_id}`}
              className="ui-btn ui-btn--secondary"
              data-testid="wo-add-child"
            >
              <Trans>Add child work order</Trans>
            </Link>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      {open ? <LinkDialog wo={wo} onClose={() => setOpen(false)} /> : null}
    </section>
  );
}

function LinkDialog({ wo, onClose }: { wo: EditableState; onClose: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const store = useStore();
  const lines = useLinkLines();
  const workOrders = useLive("work_order");
  const problemWords = useLinkProblemWords();
  const ids = { kind: useId(), search: useId() };
  const [choice, setChoice] = useState<LinkChoice>("related");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const candidates = useMemo(
    () => linkCandidates(workOrders, query, wo.entity_id),
    [workOrders, query, wo.entity_id],
  );
  const choiceText: Record<LinkChoice, string> = {
    duplicate_of: t`This is a duplicate of…`,
    parent_of: t`This is the parent of…`,
    child_of: t`This is a child of…`,
    related: t`This is related to…`,
  };
  const other = picked ? workOrders.find((w) => w.entity_id === picked) : undefined;

  async function save(): Promise<void> {
    if (busy) return;
    if (!other) {
      setProblem(t`Choose a work order.`);
      return;
    }
    const code = linkProblem({ actor, store, lines, choice, here: wo, other });
    if (code) {
      setProblem(problemWords(code));
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await sync.write(linkWrite(choice, wo, other));
      onClose();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t`Link to a work order`}
      onClose={onClose}
      closeLabel={t`Cancel`}
      busy={busy}
      data-testid="wo-link-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void save()}
            data-testid="wo-link-save"
          >
            <Trans>Link</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <Field label={t`Kind`} htmlFor={ids.kind}>
        <Select
          id={ids.kind}
          value={choice}
          disabled={busy}
          data-testid="wo-link-kind"
          onChange={(e) => {
            setChoice(e.target.value as LinkChoice);
            setProblem(null);
          }}
        >
          {LINK_CHOICES.map((c) => (
            <option key={c} value={c}>
              {choiceText[c]}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Work order`}
        htmlFor={ids.search}
        hint={t`Search by number or title among the work orders on this device.`}
        error={problem ?? undefined}
      >
        <Input
          id={ids.search}
          type="search"
          value={query}
          disabled={busy}
          data-testid="wo-link-search"
          onChange={(e) => {
            setQuery(e.target.value);
            setProblem(null);
          }}
        />
      </Field>
      {candidates.length === 0 ? (
        <p className="ui-muted">
          <Trans>No work order matches.</Trans>
        </p>
      ) : (
        <ul className="wo-links__candidates" data-testid="wo-link-candidates">
          {candidates.map((c) => (
            <li key={c.entity_id}>
              <label className="wo-links__candidate">
                <input
                  type="radio"
                  name="wo-link-target"
                  checked={picked === c.entity_id}
                  disabled={busy}
                  onChange={() => {
                    setPicked(c.entity_id);
                    setProblem(null);
                  }}
                />
                <span className="ui-mono">{numberOf(c, c.entity_id)}</span>
                <span className="wo-links__title">{fieldString(c, "title") ?? ""}</span>
                <WoStatusBadge status={statusOf(c)} />
              </label>
            </li>
          ))}
        </ul>
      )}
      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The link could not be saved: {failure}</Trans>
        </p>
      ) : null}
    </Dialog>
  );
}
