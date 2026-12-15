// The sheet behind **Fixed…** on a remark (contracts §166.3): how long it took (5 / 15 / 30 / 60
// minutes or another number), what the mechanic did by text or voice (both optional), and — only
// when the machine has an ongoing stop this person may end — «Machine is running again», on by
// default. **Confirm** is one `writeMany` of `quickFixWrites`: a finished work order marked Quick
// fix with the minutes as labour, the remark closed, the writer's `fixed` comment, the take on the
// work order and the remark, the stops ended. Offline it queues like any write and the bytes upload
// after the ops. A retry of the same sheet reuses the first try's ids (`quickFixIds`), so it never
// makes a second work order of its own.
//
// A floor-only remark's words never reach the work order managers read (the builder copies none of
// them): the hint says so, and only what is written or said here goes into it.
//
// **Without a remark** (`remark={null}` and the `asset`, contracts §166.8) the same sheet is the Quick
// fix of the scan landing and the machine page — «the operator told me out loud, I fixed it»: titled
// «Quick fix», 15 minutes already picked, nothing else required. Confirm writes the first three
// writes of `quickFixWrites` (the work order, its transition, the labour) with the take linked to
// the work order and the stop ended when the switch is on; there is no remark to answer.

import "./remarks.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { dayStartOf, LABOR_MINUTES_MAX } from "@lkup/schema";
import {
  type EditableState,
  QUICK_FIX_TEXT_MAX,
  type QuickFixRemark,
  quickFixIds,
  quickFixWrites,
} from "@lkup/sync";
import { Button, Field, Input, Textarea } from "@lkup/ui";
import { useId, useRef, useState } from "react";
import { prepareAttachment, useMaxFileBytes } from "../lib/blobs.ts";
import { endPatches, ongoing } from "../lib/downtime.ts";
import { useDowntimeEvents } from "../lib/downtime-hooks.ts";
import { FIXED_MINUTES, isFloorOnlyState } from "../lib/remarks.ts";
import { useTakeUrl } from "../lib/take-url.ts";
import { safeZone } from "../lib/wo-form.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { VoiceRecorder } from "./VoiceRecorder.tsx";

/** What the sheet hands back once the batch is written. */
export interface QuickFixSaved {
  workOrderId: string;
}

/** The minutes typed in «Other»: a whole number of 1 to a day, else null. */
function otherMinutes(text: string): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= 1 && n <= LABOR_MINUTES_MAX ? n : null;
}

/** The minutes a quick fix without a remark starts on (contracts §166.8). */
export const QUICK_FIX_DEFAULT_MINUTES = 15;

export function RemarkFixedSheet({
  remark,
  asset: place,
  onSaved,
  onCancel,
}: {
  /** The remark answered; null for a quick fix without one (then `asset` names the machine). */
  remark: EditableState | null;
  asset?: { id: string; site_id: string };
  onSaved: (saved: QuickFixSaved) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const maxBytes = useMaxFileBytes();
  const downtime = useDowntimeEvents();
  const people = useLive("person");
  const assets = useLive("asset");
  const sites = useLive("site");
  const ids = { other: useId(), text: useId(), running: useId() };
  const [picked, setPicked] = useState<number | "other" | null>(
    remark === null ? QUICK_FIX_DEFAULT_MINUTES : null,
  );
  const [other, setOther] = useState("");
  const [text, setText] = useState("");
  const [take, setTake] = useState<Blob | null>(null);
  const takeUrl = useTakeUrl(take);
  const [running, setRunning] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The seed of the first Confirm: a retry of this sheet proposes the same ids (`quickFixIds`).
  const seed = useRef<{ id: string; at: number } | null>(null);

  const assetId = (remark ? fieldString(remark, "asset_id") : place?.id) ?? "";
  const siteId = (remark ? fieldString(remark, "site_id") : place?.site_id) ?? "";
  const asset = assets.find((a) => a.entity_id === assetId);
  const floorOnly = remark !== null && isFloorOnlyState(remark);
  const minutes = picked === "other" ? otherMinutes(other) : picked;
  // «Machine is running again» only for an ongoing stop this person may end (an operator may not).
  const stops = ongoing(downtime, assetId);
  const mayEnd = endPatches(stops, actor, Date.now()).length > 0;

  async function confirm(): Promise<void> {
    if (busy) return;
    if (minutes === null) {
      return setError(
        t`Say how long it took: pick a time or type a number of minutes (1 to 1440).`,
      );
    }
    if (text.trim().length > QUICK_FIX_TEXT_MAX) return setError(t`That is too long.`);
    if (!sync.personId || !sync.node || actor === null) return setError(t`Sign in to record it.`);
    setBusy(true);
    setError(null);
    try {
      const personId = sync.personId;
      const now = Date.now();
      seed.current ??= { id: sync.node.node.newId(), at: now };
      const made = await quickFixIds(seed.current.id, seed.current.at);
      // The take rides in one transaction with the ops that name it (the same blob on both records).
      const prepared = take
        ? await prepareAttachment(
            { entity: "work_order", entity_id: made.workOrder, kind: "audio", file: take },
            maxBytes,
          )
        : null;
      const person = people.find((p) => p.entity_id === personId);
      const rate = person?.fields.hourly_rate;
      const site = sites.find((s) => s.entity_id === siteId);
      const machine = fieldString(asset, "name") ?? fieldString(asset, "code") ?? t`this machine`;
      const myName = person ? fieldString(person, "name") : null;
      const target: QuickFixRemark | null =
        remark === null
          ? null
          : floorOnly
            ? { id: remark.entity_id, floorOnly: true }
            : {
                id: remark.entity_id,
                floorOnly: false,
                title: fieldString(remark, "title") ?? "",
                description: fieldString(remark, "description"),
              };
      const writes = quickFixWrites({
        ids: made,
        siteId,
        assetId,
        personId,
        byName: myName,
        now,
        workedOn: dayStartOf(now, safeZone(fieldString(site, "timezone"))),
        rateAt: typeof rate === "number" && Number.isFinite(rate) ? rate : null,
        minutes,
        text,
        takeSha: prepared?.sha ?? null,
        remark: target,
        words: {
          quickFix: t`Quick fix`,
          quickFixOn: t`Quick fix on ${machine}`,
          voiceNote: t`Voice note`,
          fixed: t`Fixed`,
        },
        stops: running && mayEnd ? endPatches(stops, actor, now, made.workOrder) : [],
      });
      await sync.writeMany(writes, prepared ? { blobs: [prepared.blob] } : undefined);
      haptic("success");
      onSaved({ workOrderId: made.workOrder });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="req-sheet remark-fixed"
      data-testid="remark-fixed-sheet"
      data-mode={remark === null ? "quick-fix" : "remark"}
    >
      <p className="req-sheet__title">{remark === null ? t`Quick fix` : t`Fixed`}</p>
      <Field label={t`How long?`}>
        <fieldset className="remark-fixed__minutes" aria-label={t`How long?`}>
          {FIXED_MINUTES.map((m) => (
            <Button
              key={m}
              aria-pressed={picked === m}
              disabled={busy}
              onClick={() => setPicked(m)}
              data-testid={`remark-fixed-min-${m}`}
            >
              {t`${m} min`}
            </Button>
          ))}
          <Button
            aria-pressed={picked === "other"}
            disabled={busy}
            onClick={() => setPicked("other")}
            data-testid="remark-fixed-min-other"
          >
            {t`Other`}
          </Button>
        </fieldset>
        {picked === "other" ? (
          <Input
            id={ids.other}
            type="number"
            inputMode="numeric"
            min={1}
            max={LABOR_MINUTES_MAX}
            value={other}
            disabled={busy}
            placeholder={t`Minutes`}
            aria-label={t`Minutes`}
            onChange={(e) => setOther(e.target.value)}
            data-testid="remark-fixed-other"
          />
        ) : null}
      </Field>
      <Field label={t`What did you do?`} htmlFor={ids.text} optional={t`optional`}>
        <Textarea
          id={ids.text}
          rows={3}
          maxLength={QUICK_FIX_TEXT_MAX}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          data-testid="remark-fixed-text"
        />
      </Field>
      <Field label={t`Voice note`} optional={t`optional`}>
        {take ? (
          <div className="remark-form__voice" data-testid="remark-fixed-take">
            {takeUrl ? (
              // biome-ignore lint/a11y/useMediaCaption: a voice note has no transcript (contracts §161, Not here)
              <audio controls preload="metadata" src={takeUrl} aria-label={t`Voice note`} />
            ) : null}
            <Button size="sm" disabled={busy} onClick={() => setTake(null)}>
              <Trans>Remove</Trans>
            </Button>
          </div>
        ) : (
          <VoiceRecorder onKeep={setTake} />
        )}
      </Field>
      {mayEnd ? (
        <label className="settings__check" htmlFor={ids.running} data-testid="remark-fixed-running">
          <input
            id={ids.running}
            type="checkbox"
            checked={running}
            disabled={busy}
            onChange={(e) => setRunning(e.target.checked)}
          />
          <Trans>Machine is running again</Trans>
        </label>
      ) : null}
      {floorOnly ? (
        <p className="ui-muted remark-form__hint" data-testid="remark-fixed-hint">
          <Trans>
            Managers read this work order: only what you write or say here goes into it.
          </Trans>
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void confirm()}
          data-testid="remark-fixed-confirm"
        >
          <Trans>Confirm</Trans>
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
