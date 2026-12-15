// The mechanic's answer to a remark (contracts §166): **Seen** is one tap that leaves a `seen`
// comment on the remark — "Seen by Tom · 14:05" for the operator who wrote it, on the remark's page,
// in the machine's remarks on the scan landing and in the Remarks list. The button is shown to
// whoever the matrix lets change the remark's status (never its writer, never a manager for a
// floor-only remark) while the remark is new; it reads pressed once this person has a live `seen`
// row there, and a second tap does nothing. The server tells the writer once per mechanic.
// **Fixed…** (primary, beside it) opens the sheet that records a quick fix (`RemarkFixedSheet`); once
// it is written the remark reads "Fixed by Tom · 14:40 — belt tightened" (and, for whoever reads the
// work order, a link to it). **Make a work order** (contracts §166.7) opens the New work order form
// filled from the remark; saving it accepts the remark with that work order.

import "./remarks.css";
import { useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import type { EditableState, Payload } from "@lkup/sync";
import { Button, cx } from "@lkup/ui";
import { useRef, useState } from "react";
import { Link } from "react-router";
import {
  hasSeen,
  mayFix,
  mayMakeWorkOrder,
  maySeen,
  type RemarkAnswer,
  workOrderFromRemarkPath,
} from "../lib/remarks.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";
import { formatWhen } from "./DowntimeBlock.tsx";

/**
 * What the writer reads of the answer: "Seen by Tom · 14:05" (and "and 2 more"), or "Fixed by Tom ·
 * 14:40 — belt tightened". For a person who reads the quick fix's work order the fixed line ends in
 * its number, a link (an operator's device does not hold the work order, contracts §68.2: no link).
 */
export function RemarkAnswerNote({
  answer,
  testId = "remark-answer",
}: {
  answer: RemarkAnswer;
  testId?: string;
}) {
  const { t, i18n } = useLingui();
  const workOrders = useLive("work_order");
  const time = formatWhen(answer.at, Date.now(), i18n.locale);
  const name = answer.name ?? t`a mechanic`;
  if (answer.kind === "seen") {
    const more = answer.more;
    return (
      <span className="remark-answer" data-testid={testId}>
        {more > 0 ? t`Seen by ${name} · ${time} and ${more} more` : t`Seen by ${name} · ${time}`}
      </span>
    );
  }
  // The bare word «Fixed» (no line, no voice note) adds nothing after the name.
  const text = answer.text !== "" && answer.text !== t`Fixed` ? answer.text : null;
  const workOrder = workOrders.find((w) => w.entity_id === answer.workOrderId);
  return (
    <span className="remark-answer" data-testid={testId}>
      {text ? t`Fixed by ${name} · ${time} — ${text}` : t`Fixed by ${name} · ${time}`}
      {workOrder ? (
        <>
          {" · "}
          <Link to={`/work-orders/${workOrder.entity_id}`} data-testid={`${testId}-work-order`}>
            {fieldString(workOrder, "number") ?? t`Number pending`}
          </Link>
        </>
      ) : null}
    </span>
  );
}

/**
 * **Seen** for one remark, or nothing for a person who may not answer it. One tap, one `comment`
 * append `{ entity: "request", entity_id, body: «Seen», kind: "seen", by_name }`; offline it queues.
 */
export function SeenButton({
  remark,
  size = "md",
  className,
  testId = "remark-seen",
}: {
  remark: EditableState;
  size?: "md" | "sm";
  className?: string;
  testId?: string;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const comments = useReplica("comment");
  const names = usePersonNames();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A second tap before the first write settled is the same press.
  const pressing = useRef(false);
  const id = remark.entity_id;
  if (!maySeen(actor, sync.personId, remark)) return null;
  const pressed = hasSeen(comments, id, sync.personId);

  async function press(): Promise<void> {
    if (pressing.current || pressed) return;
    pressing.current = true;
    setBusy(true);
    setError(null);
    try {
      // The words are written once, in this person's language; `by_name` is the snapshot the
      // writer reads (an operator holds no colleague's person row, contracts §68.2).
      const payload: Payload = { entity: "request", entity_id: id, body: t`Seen`, kind: "seen" };
      const mine = sync.personId ? names.get(sync.personId) : undefined;
      if (mine) payload.by_name = mine.slice(0, 200);
      await sync.write({ entity: "comment", kind: "append", payload });
      haptic("success");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      pressing.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        size={size}
        className={className ? `remark-seen ${className}` : "remark-seen"}
        aria-pressed={pressed}
        disabled={busy || pressed}
        onClick={() => void press()}
        data-testid={testId}
      >
        {t`Seen`}
      </Button>
      {error ? (
        <span className="wo__error" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}

/**
 * **Fixed…** for one remark, or nothing for a person who may not answer it (the matrix: whoever may
 * change its status and create a work order at the site; never its writer, an operator or a viewer;
 * not on a machine that was deleted). It only opens the sheet; the page that shows it holds the sheet.
 */
export function FixedButton({
  remark,
  onOpen,
  size = "md",
  className,
  testId = "remark-fixed",
}: {
  remark: EditableState;
  onOpen: () => void;
  size?: "md" | "sm";
  className?: string;
  testId?: string;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const assets = useLive("asset");
  const asset = assets.find((a) => a.entity_id === fieldString(remark, "asset_id"));
  const live = asset !== undefined && asset.fields.deleted_at == null;
  if (!mayFix(actor, sync.personId, remark, live)) return null;
  return (
    <Button
      variant="primary"
      size={size}
      className={className ? `remark-fixed-btn ${className}` : "remark-fixed-btn"}
      onClick={onOpen}
      data-testid={testId}
    >
      {t`Fixed…`}
    </Button>
  );
}

/**
 * **Make a work order** for one remark, or nothing for a person who may not (the matrix: whoever may
 * change its status and create a work order at the site; never an operator or a viewer; not on a
 * machine that was deleted). A link to the New work order form, which fills itself from the remark
 * (contracts §166.7); `.ui-btn` gives it the coarse-pointer sizes of §137 like its neighbours.
 */
export function MakeWorkOrderButton({
  remark,
  size = "md",
  className,
  testId = "remark-make-wo",
}: {
  remark: EditableState;
  size?: "md" | "sm";
  className?: string;
  testId?: string;
}) {
  const { t } = useLingui();
  const actor = useActor();
  const assets = useLive("asset");
  const asset = assets.find((a) => a.entity_id === fieldString(remark, "asset_id"));
  const live = asset !== undefined && asset.fields.deleted_at == null;
  if (!mayMakeWorkOrder(actor, remark, live)) return null;
  return (
    <Link
      to={workOrderFromRemarkPath(remark.entity_id)}
      className={cx(
        "ui-btn",
        "ui-btn--secondary",
        size === "sm" && "ui-btn--sm",
        "remark-make-wo",
        className,
      )}
      data-testid={testId}
    >
      {t`Make a work order`}
    </Link>
  );
}
