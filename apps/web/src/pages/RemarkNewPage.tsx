// `/remarks/new?asset=<id>` (contracts §165.6): «Tell the mechanic». An operator who just scanned a
// machine sends the technicians of its site a few words, a photo or a voice note — no priority, no
// «Is the machine stopped?», no kind of problem. The machine is required (the scan opens the form
// with it); what was noticed is optional, but one of the three — text, a photo, a take — must be
// there. **Floor only** keeps the remark from managers and viewers (operators, mechanics and
// administrators read it); the switch shows only where the matrix lets this person make one. Submit
// is one `writeMany` of the `request` create (kind `remark`), then the photos and the voice note
// through `useAttach` (queued on the device and uploaded after the push, online or not, contracts
// §23), then the remark's page, which says «Sent to the mechanics». The voice note is recorded
// through `VoiceRecorder` with `onKeep`: Save hands the take to this form instead of attaching it,
// because the remark does not exist yet.

import "../components/remarks.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { canWrite, REMARK_TEXT_MAX } from "@lkup/schema";
import { Button, EmptyState, Field, PageHeader, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { VoiceRecorder } from "../components/VoiceRecorder.tsx";
import { useAssetData } from "../lib/assets.tsx";
import { useAttach } from "../lib/blobs.ts";
import { REMARK_PHOTOS_MAX, type RemarkSentState, remarkWords } from "../lib/remarks.ts";
import { assetLabel } from "../lib/requests.tsx";
import { useTakeUrl } from "../lib/take-url.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";

/** What tells two picked files apart (the camera names every shot the same on some phones). */
function photoKey(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

export function RemarkNewPage() {
  const { t } = useLingui();
  const sync = useSync();
  const attach = useAttach();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const actor = useActor();
  const names = usePersonNames();
  const assets = useLive("asset");
  const ids = { text: useId(), photo: useId(), floor: useId() };
  const [text, setText] = useState("");
  const [photos, setPhotos] = useState<File[]>([]);
  // The one voice note the form holds until Send (more go on the remark's page, contracts §161).
  const [take, setTake] = useState<Blob | null>(null);
  const takeUrl = useTakeUrl(take);
  const [floorOnly, setFloorOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const asset = assets.find((a) => a.entity_id === params.get("asset"));
  const siteId = fieldString(asset, "site_id") ?? "";
  // Contracts §182.2: the remark leads up to the machine (Assets › its places › the machine).
  const places = useAssetData();
  const machine = places.assetById.get(params.get("asset") ?? "");
  useCrumbs(machine ? assetChain(machine, places.assetById, places.locationById, t`Assets`) : null);
  /** The create the matrix is asked about: as oneself, a remark, floor-only or not. */
  const draft = (floor: boolean) => ({
    site_id: siteId,
    kind: "remark",
    floor_only: floor,
    reporter_id: sync.personId,
  });
  const mayTell =
    actor !== null && siteId !== "" && canWrite(actor, "request", "create", draft(false)).ok;
  // Contracts §165.6: shown only where the matrix lets this person make a floor-only remark (not a manager).
  const mayFloorOnly =
    actor !== null && siteId !== "" && canWrite(actor, "request", "create", draft(true)).ok;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !asset) return;
    const said = text.trim();
    if (said === "" && photos.length === 0 && take === null) {
      return setError(t`Say what you noticed, or add a photo or a voice note.`);
    }
    if (!sync.personId || !sync.node) return setError(t`Sign in to tell the mechanic.`);
    setBusy(true);
    setError(null);
    try {
      const requestId = sync.node.node.newId();
      // Contracts §165.1: no text → «Voice note», else «Photo» (written once, in this person's language).
      const words = remarkWords(said, take ? t`Voice note` : t`Photo`);
      const payload: Record<string, unknown> = {
        site_id: siteId,
        asset_id: asset.entity_id,
        kind: "remark",
        floor_only: mayFloorOnly && floorOnly,
        title: words.title,
        status: "new",
        reporter_id: sync.personId,
      };
      if (words.description !== null) payload.description = words.description;
      // A display snapshot: an operator reads no colleague's person row (contracts §68.2).
      const myName = names.get(sync.personId);
      if (myName) payload.reporter_name = myName.slice(0, 200);
      await sync.writeMany([{ entity: "request", entity_id: requestId, kind: "create", payload }]);
      haptic("success");
      const state: RemarkSentState = { sent: true };
      const keep = async (input: Parameters<typeof attach>[0]) => {
        try {
          await attach(input);
        } catch (e) {
          // The first refusal is reported; the rest are still tried.
          state.photoError ??= e instanceof Error ? e.message : String(e);
        }
      };
      for (const file of photos) {
        await keep({ entity: "request", entity_id: requestId, kind: "photo", file });
      }
      if (take) await keep({ entity: "request", entity_id: requestId, kind: "audio", file: take });
      navigate(`/requests/${requestId}`, { state });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  /** Photos picked or taken, added to the ones already chosen; the same file twice counts once. */
  function addPhotos(list: FileList | null): void {
    if (!list || list.length === 0) return;
    // A copy now: the input resets right after the pick, which empties the live FileList.
    const picked = Array.from(list);
    setPhotos((current) => {
      const keys = new Set(current.map(photoKey));
      const next = [...current];
      for (const file of picked) {
        if (keys.has(photoKey(file))) continue;
        keys.add(photoKey(file));
        next.push(file);
      }
      return next.slice(0, REMARK_PHOTOS_MAX);
    });
  }

  if (!sync.ready) return <OpeningDatabase />;

  if (!asset) {
    // Contracts §165.6: the machine is required, and the scan is how the form gets one.
    return (
      <>
        <PageHeader title={t`Tell the mechanic`} />
        <EmptyState
          title={<Trans>Scan the machine first</Trans>}
          description={
            <Trans>
              Scan the label on the machine, then tap Tell the mechanic. The remark is about that
              machine.
            </Trans>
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

  if (!mayTell) {
    return (
      <>
        <PageHeader title={t`Tell the mechanic`} />
        <EmptyState
          title={<Trans>View only</Trans>}
          description={<Trans>You can see this machine but not send a remark about it.</Trans>}
          action={
            <Link to={`/assets/${asset.entity_id}`} className="ui-btn ui-btn--secondary">
              {t`Back to the machine`}
            </Link>
          }
        />
      </>
    );
  }

  return (
    <>
      <PageHeader title={t`Tell the mechanic`} />
      <p className="req-target" data-testid="remark-target">
        <Trans>
          On <strong>{assetLabel(asset)}</strong>
        </Trans>
      </p>
      <form
        className="report__form req-form"
        onSubmit={onSubmit}
        noValidate
        aria-label={t`Tell the mechanic`}
        data-testid="remark-form"
      >
        <Field label={t`What did you notice?`} htmlFor={ids.text} optional={t`optional`}>
          <Textarea
            id={ids.text}
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={REMARK_TEXT_MAX}
          />
        </Field>
        <Field label={t`Photo`} htmlFor={ids.photo} optional={t`optional`}>
          <div className="req-photos">
            <input
              id={ids.photo}
              className="ui-visually-hidden"
              type="file"
              accept="image/*"
              capture="environment"
              onChange={(e) => {
                addPhotos(e.target.files);
                e.target.value = "";
              }}
            />
            <label className="ui-btn ui-btn--secondary req-photos__button" htmlFor={ids.photo}>
              <Trans>Add photo</Trans>
            </label>
          </div>
          {photos.length > 0 ? (
            <ul className="req-photos__list" data-testid="remark-photos">
              {photos.map((file) => (
                <li key={photoKey(file)} className="req-photos__item">
                  <span className="req-photos__name">{file.name}</span>
                  <button
                    type="button"
                    className="req-photos__remove"
                    aria-label={t`Remove ${file.name}`}
                    onClick={() => setPhotos((list) => list.filter((f) => f !== file))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </Field>
        <Field label={t`Voice note`} optional={t`optional`}>
          {take ? (
            <div className="remark-form__voice" data-testid="remark-take">
              {takeUrl ? (
                // biome-ignore lint/a11y/useMediaCaption: a voice note has no transcript (contracts §161, Not here)
                <audio controls preload="metadata" src={takeUrl} aria-label={t`Voice note`} />
              ) : null}
              <Button size="sm" onClick={() => setTake(null)} data-testid="remark-take-remove">
                <Trans>Remove</Trans>
              </Button>
            </div>
          ) : (
            <VoiceRecorder onKeep={setTake} />
          )}
        </Field>
        {mayFloorOnly ? (
          <div className="remark-form__floor">
            <label
              className="settings__check"
              htmlFor={ids.floor}
              data-testid="remark-floor-switch"
            >
              <input
                id={ids.floor}
                type="checkbox"
                checked={floorOnly}
                aria-describedby={`${ids.floor}-hint`}
                onChange={(e) => setFloorOnly(e.target.checked)}
              />
              <Trans>Floor only — managers will not see it</Trans>
            </label>
            <p id={`${ids.floor}-hint`} className="ui-muted remark-form__hint">
              <Trans>Operators and mechanics see it. Your administrator can see it too.</Trans>
            </p>
          </div>
        ) : null}
        <div className="report__actions">
          <Button type="submit" variant="primary" block disabled={busy}>
            <Trans>Send</Trans>
          </Button>
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </form>
    </>
  );
}
