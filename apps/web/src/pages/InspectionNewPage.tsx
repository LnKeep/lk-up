// `/inspections/new?asset=<id>` (contracts §170.4): the operator's check of a machine on one screen.
// The machine's check procedure (`asset.check_procedure_id`, switched to **Operator check** by a
// manager) is asked item by item: a section is a heading, a Yes / No item shows **Yes** and **No**
// side by side, half the width each and at least 56 px tall on a coarse pointer (§137), the picked
// one filled; a number item takes a decimal with its unit and limits and says «Out of limits —
// counts as No» when it is; `show_if` as on a work order (§53) — an answer to an item that hides
// again is dropped. **Done** (sticky) waits until every shown item has an answer; it is one
// `writeMany` of `inspectionWrites` (the append alone in part 7a, its id from the first press's
// seed so a retry never makes a second check) and then the machine: «Check saved · 1 No». Offline
// it queues like any write; leaving the screen keeps nothing. Two operators, or one twice, make two
// checks. A text, photo or signature item is never asked.
//
// **A No** (a Yes / No item answered No, a number out of its limits — §170.5) offers one optional photo
// (the camera) and a few optional words; Done then writes, ahead of the check and in the same batch, a
// remark to the mechanics per No with that photo and those words, or — when the same item's earlier No
// is still a `new` remark — a comment «Still no — <date>» (and the photo) on that remark instead of a
// second one. The photo's bytes ride in the same `writeMany`, so a closed tab keeps all or none.
//
// **`kind=washdown`** (contracts §172.3) is the same screen for the machine's washdown checklist
// (`asset.washdown_procedure_id`), opened by the scan's **Washdown done** tile: «Washdown: <title>», the
// same items, the same No block and Done gate. Done is one `writeMany` of `inspectionWrites` with
// `kind: "washdown"` — per No the remark (words «From the washdown checklist «<title>»»), the run at T
// and the §171 `washdown` comment at T + 1 ms — and then the machine: «Washdown recorded · 1 left».
// «Already reported» compares runs with runs.

import "./inspection.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { type InspectionKind, REMARK_TEXT_MAX } from "@lkup/schema";
import {
  type CheckAnswer,
  type CheckAnswers,
  checkAnswers,
  checkComplete,
  inspectionIds,
  inspectionWrites,
  type NoExtra,
  shownCheckItems,
} from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { useAssetData } from "../lib/assets.tsx";
import { prepareAttachment, useMaxFileBytes } from "../lib/blobs.ts";
import {
  type CheckSavedState,
  type MachineCheckProcedure,
  stillNoTargets,
  useMachineCheck,
  useMachineWashdown,
  type WashdownSavedState,
} from "../lib/inspections.ts";
import { formatLimits, isOutOfLimits, parseReading } from "../lib/pm.ts";
import { assetLabel } from "../lib/requests.tsx";
import { usePersonNames } from "../lib/work-orders.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export function InspectionNewPage() {
  const { t } = useLingui();
  const sync = useSync();
  const [params] = useSearchParams();
  const assets = useLive("asset");
  const asset = assets.find((a) => a.entity_id === params.get("asset"));
  const siteId = fieldString(asset, "site_id") ?? "";
  const check = useMachineCheck({ id: asset?.entity_id ?? "", site_id: siteId });
  const washdown = useMachineWashdown({ id: asset?.entity_id ?? "", site_id: siteId });
  // Contracts §172.3: `kind=washdown` is the machine's washdown checklist, the same screen.
  const kind: InspectionKind = params.get("kind") === "washdown" ? "washdown" : "check";
  const run = kind === "washdown";
  const procedure = run ? washdown.list : check.procedure;
  const mayRun = run ? washdown.mayRun : check.mayRun;
  const heading = run ? t`Washdown done` : t`Check the machine`;
  // Contracts §182.2: the check leads up to the machine (Assets › its places › the machine).
  const places = useAssetData();
  const machine = places.assetById.get(params.get("asset") ?? "");
  useCrumbs(machine ? assetChain(machine, places.assetById, places.locationById, t`Assets`) : null);

  if (!sync.ready) return <OpeningDatabase />;

  if (!asset) {
    // The machine is required, and the scan is how the screen gets one.
    return (
      <>
        <PageHeader title={heading} />
        <EmptyState
          title={<Trans>Scan the machine first</Trans>}
          description={
            run ? (
              <Trans>
                Scan the label on the machine, then tap Washdown done. The washdown checklist is
                about that machine.
              </Trans>
            ) : (
              <Trans>
                Scan the label on the machine, then tap Check the machine. The check is about that
                machine.
              </Trans>
            )
          }
          action={
            <Link to="/scan" className="ui-btn ui-btn--primary">
              {t`Scan a machine`}
            </Link>
          }
        />
      </>
    );
  }
  const back = (
    <Link to={`/assets/${asset.entity_id}`} className="ui-btn ui-btn--secondary">
      {t`Back to the machine`}
    </Link>
  );
  if (!procedure) {
    return (
      <>
        <PageHeader title={heading} />
        <EmptyState
          title={
            run ? (
              <Trans>This machine has no washdown checklist</Trans>
            ) : (
              <Trans>This machine has no check</Trans>
            )
          }
          description={
            run ? (
              <Trans>
                A manager picks the list in the machine's form: Edit, then Washdown checklist. The
                procedure must be used as a washdown checklist first.
              </Trans>
            ) : (
              <Trans>
                A manager picks the check in the machine's form: Edit, then Operator check. The
                procedure must be switched to Operator check first.
              </Trans>
            )
          }
          action={back}
        />
      </>
    );
  }
  if (!mayRun) {
    return (
      <>
        <PageHeader title={heading} />
        <EmptyState
          title={<Trans>View only</Trans>}
          description={
            run ? (
              <Trans>You can see this machine but not record its washdown.</Trans>
            ) : (
              <Trans>You can see this machine but not check it.</Trans>
            )
          }
          action={back}
        />
      </>
    );
  }
  return (
    <CheckScreen
      assetId={asset.entity_id}
      siteId={siteId}
      label={assetLabel(asset) ?? ""}
      procedure={procedure}
      kind={kind}
    />
  );
}

function CheckScreen({
  assetId,
  siteId,
  label,
  procedure,
  kind,
}: {
  assetId: string;
  siteId: string;
  label: string;
  procedure: MachineCheckProcedure;
  kind: InspectionKind;
}) {
  const run = kind === "washdown";
  const { t, i18n } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const names = usePersonNames();
  const maxBytes = useMaxFileBytes();
  const inspections = useReplica("inspection");
  const requests = useLive("request");
  const { items, version } = procedure.checklist;
  const ids = useId();
  // What is picked (Yes / No) and typed (numbers, as text so «7.» can be typed on the way).
  const [picks, setPicks] = useState<Readonly<Record<string, boolean>>>({});
  const [texts, setTexts] = useState<Readonly<Record<string, string>>>({});
  // What a No may carry: one photo and a few words, by item (kept only while the item stays a No).
  const [photos, setPhotos] = useState<Readonly<Record<string, File>>>({});
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The seed of the first Done: a retry of this screen proposes the same id (`inspectionIds`).
  const seed = useRef<{ id: string; at: number } | null>(null);

  const answers = useMemo(() => answersOf(items, picks, texts), [items, picks, texts]);
  const shown = useMemo(() => shownCheckItems(items, answers), [items, answers]);
  const complete = checkComplete(items, answers);
  // «Still no»: the machine's newest earlier check (a run: run) has a No on the item whose remark is still new.
  const still = useMemo(
    () => stillNoTargets(inspections, requests, assetId, null, kind),
    [inspections, requests, assetId, kind],
  );

  /** Keeps the picks and texts of the items still shown: an answer to an item that hides again is dropped. */
  function settle(
    nextPicks: Readonly<Record<string, boolean>>,
    nextTexts: Readonly<Record<string, string>>,
  ): void {
    setError(null);
    const visible = new Set(
      shownCheckItems(items, answersOf(items, nextPicks, nextTexts)).map((i) => i.id),
    );
    const keep = <V,>(all: Readonly<Record<string, V>>): Record<string, V> =>
      Object.fromEntries(Object.entries(all).filter(([id]) => visible.has(id)));
    setPicks(keep(nextPicks));
    setTexts(keep(nextTexts));
    setPhotos((all) => keep(all));
    setNotes((all) => keep(all));
  }

  /** What the photo and words of a No need from this screen's state. */
  const extraProps = (itemId: string) => ({
    itemId,
    photo: photos[itemId] ?? null,
    note: notes[itemId] ?? "",
    open: still[itemId] !== undefined,
    busy,
    onPhoto: (file: File | null) =>
      setPhotos((all) => {
        const { [itemId]: _gone, ...rest } = all;
        return file ? { ...rest, [itemId]: file } : rest;
      }),
    onNote: (text: string) => setNotes((all) => ({ ...all, [itemId]: text })),
  });

  const pick = (itemId: string, pass: boolean): void => settle({ ...picks, [itemId]: pass }, texts);
  const type = (itemId: string, text: string): void => settle(picks, { ...texts, [itemId]: text });

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !complete) return;
    if (!sync.personId || !sync.node) return setError(t`Sign in to check the machine.`);
    setBusy(true);
    setError(null);
    try {
      const now = Date.now();
      seed.current ??= { id: sync.node.node.newId(), at: now };
      const made = await inspectionIds(
        seed.current.id,
        seed.current.at,
        items.map((item) => item.id),
      );
      const given = checkAnswers(items, answers);
      // «Still no» is judged again at Done, without a first try of this very screen (a retry).
      const open = stillNoTargets(inspections, requests, assetId, made.inspection, kind);
      const extras: Record<string, NoExtra> = {};
      const blobs = new Map<string, { sha: string; mime: string; bytes: Uint8Array }>();
      for (const answer of given) {
        if (answer.pass) continue;
        const file = photos[answer.item_id];
        const extra: NoExtra = { text: (notes[answer.item_id] ?? "").trim() };
        if (file) {
          // The photo belongs to the remark this No makes, or to the open one it adds to.
          const target = open[answer.item_id] ?? made.items[answer.item_id]?.remark ?? "";
          const prepared = await prepareAttachment(
            { entity: "request", entity_id: target, kind: "photo", file },
            maxBytes,
          );
          extra.photoSha = prepared.sha;
          blobs.set(prepared.sha, prepared.blob);
        }
        extras[answer.item_id] = extra;
      }
      const checkTitle = procedure.title;
      const when = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" }).format(now);
      const mine = names.get(sync.personId) ?? null;
      const writes = inspectionWrites({
        ids: made,
        siteId,
        assetId,
        procedureId: procedure.id,
        title: procedure.title,
        version,
        items,
        answers,
        personId: sync.personId,
        // A display snapshot: an operator reads no colleague's person row (contracts §68.2).
        byName: mine,
        extras,
        still: open,
        // Written once, in the runner's language (as a remark's «Voice note»).
        words: {
          fromCheck: run
            ? t`From the washdown checklist «${checkTitle}»`
            : t`From the check «${checkTitle}»`,
          stillNo: t`Still no — ${when}`,
        },
        // Contracts §172.1 d: a run is stamped T and ends with the §171 comment at T + 1 ms.
        ...(run
          ? {
              kind,
              at: seed.current.at,
              washdown: { body: t`Washdown done`, byName: mine },
            }
          : {}),
      });
      await sync.writeMany(writes, blobs.size > 0 ? { blobs: [...blobs.values()] } : undefined);
      haptic("success");
      const no = given.filter((a) => !a.pass).length;
      const state: CheckSavedState & WashdownSavedState = run
        ? { washdownSaved: { no } }
        : { checkSaved: { no } };
      navigate(`/assets/${assetId}?from=scan`, { replace: true, state });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title={run ? t`Washdown: ${procedure.title}` : t`Check: ${procedure.title}`} />
      <p className="req-target" data-testid="check-target">
        <Trans>
          On <strong>{label}</strong>
        </Trans>
      </p>
      <form
        className="check"
        onSubmit={(e) => void submit(e)}
        noValidate
        aria-label={run ? t`Washdown done` : t`Check the machine`}
        data-testid="check-form"
      >
        {shown.map((item) => {
          if (item.kind === "section") {
            return (
              <h2 key={item.id} className="check__section" data-testid={`check-section-${item.id}`}>
                {item.label}
              </h2>
            );
          }
          if (item.kind === "pass_fail") {
            const picked = picks[item.id];
            return (
              <fieldset key={item.id} className="check__item" data-testid={`check-item-${item.id}`}>
                <legend className="check__label">{item.label}</legend>
                <div className="check__verdict">
                  <button
                    type="button"
                    className="check__yes"
                    aria-pressed={picked === true}
                    disabled={busy}
                    onClick={() => pick(item.id, true)}
                    data-testid={`check-yes-${item.id}`}
                  >
                    <Trans>Yes</Trans>
                  </button>
                  <button
                    type="button"
                    className="check__no"
                    aria-pressed={picked === false}
                    disabled={busy}
                    onClick={() => pick(item.id, false)}
                    data-testid={`check-no-${item.id}`}
                  >
                    <Trans>No</Trans>
                  </button>
                </div>
                {picked === false ? <NoExtras {...extraProps(item.id)} /> : null}
              </fieldset>
            );
          }
          // a number
          const text = texts[item.id] ?? "";
          const value = parseReading(text);
          const out = value !== null && isOutOfLimits(item, value);
          const limits = formatLimits({ min: item.min, max: item.max });
          return (
            <div key={item.id} className="check__item" data-testid={`check-item-${item.id}`}>
              <label htmlFor={`${ids}-${item.id}`} className="check__label">
                {item.label}
              </label>
              <div className="check__number">
                <Input
                  id={`${ids}-${item.id}`}
                  className="check__value"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={text}
                  invalid={out}
                  disabled={busy}
                  onChange={(e) => type(item.id, e.target.value)}
                  data-testid={`check-value-${item.id}`}
                />
                {item.unit ? <span className="check__unit">{item.unit}</span> : null}
                {limits !== "" ? (
                  <span className="ui-muted check__limits" data-testid={`check-limits-${item.id}`}>
                    {limits}
                  </span>
                ) : null}
              </div>
              {text.trim() !== "" && value === null ? (
                <p className="ui-muted check__hint">
                  <Trans>Type a number.</Trans>
                </p>
              ) : null}
              {out && value !== null ? (
                <p className="check__out" role="status" data-testid={`check-out-${item.id}`}>
                  <Trans>Out of limits — counts as No</Trans>
                </p>
              ) : null}
              {out && value !== null ? <NoExtras {...extraProps(item.id)} /> : null}
            </div>
          );
        })}
        <nav className="wo__actions check__bar" aria-label={t`Check actions`}>
          {complete ? null : (
            <p className="ui-muted check__hint" id={`${ids}-hint`} data-testid="check-hint">
              <Trans>Answer every item</Trans>
            </p>
          )}
          <div className="wo__buttons">
            <Button
              type="submit"
              variant="primary"
              block
              disabled={busy || !complete}
              aria-describedby={complete ? undefined : `${ids}-hint`}
              data-testid="check-done"
            >
              <Trans>Done</Trans>
            </Button>
          </div>
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </nav>
      </form>
    </>
  );
}

/**
 * What a No may carry (contracts §170.5): one optional photo from the camera and a few optional
 * words. A check never waits for either. When the item's earlier No is still an open remark the
 * screen says so: this one adds to it instead of making another.
 */
function NoExtras({
  itemId,
  photo,
  note,
  open,
  busy,
  onPhoto,
  onNote,
}: {
  itemId: string;
  photo: File | null;
  note: string;
  open: boolean;
  busy: boolean;
  onPhoto: (file: File | null) => void;
  onNote: (text: string) => void;
}) {
  const { t } = useLingui();
  const uid = useId();
  return (
    <div className="check__extra" data-testid={`check-extra-${itemId}`}>
      {open ? (
        <p className="ui-muted check__hint" data-testid={`check-still-${itemId}`}>
          <Trans>Already reported — this adds to it.</Trans>
        </p>
      ) : null}
      {photo ? (
        <ul className="req-photos__list">
          <li className="req-photos__item">
            <span className="req-photos__name" data-testid={`check-photo-name-${itemId}`}>
              {photo.name}
            </span>
            <button
              type="button"
              className="req-photos__remove"
              aria-label={t`Remove ${photo.name}`}
              disabled={busy}
              onClick={() => onPhoto(null)}
              data-testid={`check-photo-remove-${itemId}`}
            >
              ×
            </button>
          </li>
        </ul>
      ) : (
        <div className="req-photos">
          <input
            id={`${uid}-photo`}
            className="ui-visually-hidden"
            type="file"
            accept="image/*"
            capture="environment"
            disabled={busy}
            onChange={(e) => {
              onPhoto(e.target.files?.[0] ?? null);
              e.target.value = "";
            }}
            data-testid={`check-photo-${itemId}`}
          />
          <label className="ui-btn ui-btn--secondary req-photos__button" htmlFor={`${uid}-photo`}>
            <Trans>Add photo</Trans>
          </label>
        </div>
      )}
      <Field label={t`What did you notice?`} htmlFor={`${uid}-note`} optional={t`optional`}>
        <Textarea
          id={`${uid}-note`}
          rows={2}
          maxLength={REMARK_TEXT_MAX}
          value={note}
          disabled={busy}
          onChange={(e) => onNote(e.target.value)}
          data-testid={`check-note-${itemId}`}
        />
      </Field>
    </div>
  );
}

/** The answers the picks and the typed numbers make: a number counts once it reads as a number. */
function answersOf(
  items: readonly { id: string; kind: string }[],
  picks: Readonly<Record<string, boolean>>,
  texts: Readonly<Record<string, string>>,
): CheckAnswers {
  const out: Record<string, CheckAnswer> = {};
  for (const item of items) {
    if (item.kind === "pass_fail") {
      const pass = picks[item.id];
      if (pass !== undefined) out[item.id] = { pass };
    } else if (item.kind === "number") {
      const value = parseReading(texts[item.id] ?? "");
      if (value !== null) out[item.id] = { value };
    }
  }
  return out;
}
