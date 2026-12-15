// The floor plan on the location page (plan 6.1 П3; contracts §102.6, §102.7): the plan image with
// a pin per asset, each pin the asset's lamp (down → stop; degraded or open work → warn; running →
// run; retired → unlit — the lamp tokens, so the themes and the colour-blind lamps follow), a tap
// on a pin opens the asset. Pinch and drag on a phone, ctrl + wheel (a trackpad pinch) on the Mac,
// and + / − / Fit buttons — pointer events, no dependency. Managers: Add a floor plan…, Replace,
// Remove (the pins go with it, one `writeMany`), and Edit pins — pick an asset of this location or
// below, tap where it stands; drag a pin to move it (one update on release), arrow keys move a
// selected pin, Remove pin; the pins of assets no longer here are listed with Remove them.

import "./floor-plan.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { roleAt, roleAtLeast, switchedOff } from "@lkup/schema";
import { Button, Field, Lamp, Select } from "@lkup/ui";
import {
  type ChangeEvent,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";
import type { AssetRow, LocationRow } from "../lib/asset-tree.ts";
import { compareAssets } from "../lib/asset-tree.ts";
import { useAssetLabels } from "../lib/assets.tsx";
import { BlobTooLargeError, useAttachWith, useBlobSrc } from "../lib/blobs.ts";
import {
  clampView,
  fitView,
  isPlanImage,
  movePinWrite,
  openWorkByAsset,
  type PlanBox,
  type PlanView,
  panBy,
  percentAt,
  pinCandidates,
  pinsOf,
  placePinWrite,
  planPins,
  removePinWrite,
  removePlanWrites,
  type ShownPin,
  zoomAt,
} from "../lib/floor-plans.ts";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive } from "../sync/replica.ts";

interface Props {
  location: LocationRow;
  assets: readonly AssetRow[];
  assetById: ReadonlyMap<string, AssetRow>;
  locationById: ReadonlyMap<string, LocationRow>;
}

/** The plan section: nothing for a reader without a plan, Add a floor plan… for a manager. */
export function FloorPlanSection(props: Props) {
  const { location } = props;
  const actor = useActor();
  // Contracts §118.6: pins and the plan image are `edit_assets`; a role without it reads the plan only.
  const manager =
    roleAtLeast(actor ? roleAt(actor, location.site_id) : null, "manager") &&
    !(actor && switchedOff(actor, "edit_assets", location.site_id));
  if (!location.plan_blob_sha && !manager) return null;
  return <FloorPlanBody {...props} manager={manager} />;
}

function FloorPlanBody({
  location,
  assets,
  assetById,
  locationById,
  manager,
}: Props & { manager: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const attachWith = useAttachWith();
  const labels = useAssetLabels();
  const pinStates = useLive("floor_plan_pin");
  const workOrders = useLive("work_order");
  const fileInput = useRef<HTMLInputElement>(null);
  const fileId = useId();
  const pickId = useId();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [placing, setPlacing] = useState("");
  const [selected, setSelected] = useState<string | null>(null);

  const pins = useMemo(() => pinsOf(pinStates, location.id), [pinStates, location.id]);
  const openWork = useMemo(() => openWorkByAsset(workOrders), [workOrders]);
  const { shown, stale } = useMemo(
    () => planPins(pins, location, assetById, locationById, openWork),
    [pins, location, assetById, locationById, openWork],
  );
  const candidates = useMemo(
    () =>
      pinCandidates(
        assets,
        location,
        assetById,
        locationById,
        new Set(pins.map((p) => p.asset_id)),
      ).sort(compareAssets),
    [assets, location, assetById, locationById, pins],
  );

  const lampWord = (pin: ShownPin): string => {
    switch (pin.lamp) {
      case "stop":
        return labels.status.down;
      case "warn":
        return pin.asset.status === "degraded" ? labels.status.degraded : t`Open work`;
      case "run":
        return labels.status.operational;
      default:
        return labels.status.retired;
    }
  };

  async function run(writes: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setProblem(null);
    try {
      await writes();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setProblem(t`The change could not be saved: ${message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!isPlanImage(file)) {
      setProblem(t`Choose a PNG, JPEG or WebP image of the plan.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await attachWith(
        { entity: "location", entity_id: location.id, kind: "other", file },
        (sha) => [
          {
            entity: "location",
            entity_id: location.id,
            kind: "update",
            payload: { plan_blob_sha: sha },
          },
        ],
      );
    } catch (e) {
      if (e instanceof BlobTooLargeError) {
        const mb = e.maxMb;
        setProblem(t`The image is larger than ${mb} MB, the largest file allowed here.`);
      } else {
        const message = e instanceof Error ? e.message : String(e);
        setProblem(t`The plan could not be attached: ${message}`);
      }
    } finally {
      setBusy(false);
    }
  }

  function removePlan(): void {
    if (!window.confirm(t`Remove the floor plan and its pins?`)) return;
    void run(() => sync.writeMany(removePlanWrites(location.id, pins)));
    setEditing(false);
    setSelected(null);
  }

  const selectedPin = shown.find((p) => p.id === selected) ?? null;
  const staleCount = stale.length;
  const selectedName = selectedPin ? pinName(selectedPin.asset) : "";

  return (
    <section
      className="wo__section floor-plan"
      aria-labelledby="floor-plan-title"
      data-testid="location-plan"
    >
      <h2 id="floor-plan-title" className="wo__section-title">
        <Trans>Floor plan</Trans>
      </h2>
      {manager ? (
        <input
          ref={fileInput}
          id={fileId}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="floor-plan__file"
          onChange={(e) => void onFile(e)}
          data-testid="plan-file"
          tabIndex={-1}
          aria-hidden="true"
        />
      ) : null}
      {location.plan_blob_sha ? (
        <>
          <PlanViewport
            sha={location.plan_blob_sha}
            pins={shown}
            editing={editing}
            selected={selected}
            lampWord={lampWord}
            placing={placing !== ""}
            onPlace={(x, y) => {
              const assetId = placing;
              setPlacing("");
              void run(() => sync.write(placePinWrite(location, assetId, x, y)));
            }}
            onMove={(id, x, y) => void run(() => sync.write(movePinWrite(id, x, y)))}
            onSelect={setSelected}
          />
          <ul className="floor-plan__legend" aria-label={t`What the pins mean`}>
            <li>
              <Lamp state="run" /> {labels.status.operational}
            </li>
            <li>
              <Lamp state="warn" /> <Trans>Degraded or open work</Trans>
            </li>
            <li>
              <Lamp state="stop" /> {labels.status.down}
            </li>
            <li>
              <Lamp state="run" lit={false} /> {labels.status.retired}
            </li>
          </ul>
          {shown.length === 0 && !editing ? (
            <p className="ui-muted wo__desc">
              <Trans>No assets are pinned on this plan yet.</Trans>
            </p>
          ) : null}
        </>
      ) : (
        <p className="ui-muted wo__desc">
          <Trans>
            Add an image of this place — a drawing or a photo of the layout — and pin its assets on
            it.
          </Trans>
        </p>
      )}

      {manager && editing && location.plan_blob_sha ? (
        <div className="floor-plan__edit" data-testid="plan-edit">
          <Field
            label={t`Asset to place`}
            htmlFor={pickId}
            hint={
              placing
                ? t`Now tap the plan where it stands.`
                : t`Assets of this location or below without a pin here.`
            }
          >
            <Select
              id={pickId}
              value={placing}
              onChange={(e) => {
                setPlacing(e.target.value);
                setSelected(null);
              }}
              disabled={busy}
              data-testid="plan-place-asset"
            >
              <option value="">
                {candidates.length === 0 ? t`Every asset here has a pin` : t`Choose an asset…`}
              </option>
              {candidates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code ? `${a.code} · ${a.name}` : a.name}
                </option>
              ))}
            </Select>
          </Field>
          {selectedPin ? (
            <p className="floor-plan__selected" data-testid="plan-selected">
              <span>
                <Trans>{selectedName}: drag it, or move it with the arrow keys.</Trans>
              </span>{" "}
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => {
                  const id = selectedPin.id;
                  setSelected(null);
                  void run(() => sync.write(removePinWrite(id)));
                }}
                data-testid="plan-remove-pin"
              >
                <Trans>Remove pin</Trans>
              </Button>
            </p>
          ) : null}
        </div>
      ) : null}

      {manager && stale.length > 0 ? (
        <p className="floor-plan__stale ui-muted" data-testid="plan-stale">
          <Plural
            value={staleCount}
            one="# pin of an asset no longer here."
            other="# pins of assets no longer here."
          />{" "}
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void run(() => sync.writeMany(stale.map((p) => removePinWrite(p.id))))}
          >
            <Trans>Remove them</Trans>
          </Button>
        </p>
      ) : null}

      {problem ? (
        <p className="ui-field__error" role="alert">
          {problem}
        </p>
      ) : null}

      {manager ? (
        <div className="wo__buttons floor-plan__actions">
          {location.plan_blob_sha ? (
            <>
              <Button
                size="sm"
                variant={editing ? "primary" : "secondary"}
                aria-pressed={editing}
                onClick={() => {
                  setEditing((e) => !e);
                  setPlacing("");
                  setSelected(null);
                }}
                data-testid="plan-edit-pins"
              >
                {editing ? <Trans>Done</Trans> : <Trans>Edit pins</Trans>}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => fileInput.current?.click()}
                data-testid="plan-replace"
              >
                <Trans>Replace plan…</Trans>
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={removePlan}
                data-testid="plan-remove"
              >
                <Trans>Remove plan</Trans>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => fileInput.current?.click()}
              data-testid="plan-add"
            >
              {busy ? <Trans>Attaching…</Trans> : <Trans>Add a floor plan…</Trans>}
            </Button>
          )}
        </div>
      ) : null}
    </section>
  );
}

/** «A-0042 · Press» or the name. */
function pinName(asset: AssetRow): string {
  return asset.code ? `${asset.code} · ${asset.name}` : asset.name;
}

/** A plan whose image has not loaded yet is drawn 4 : 3. */
const DEFAULT_ASPECT = 0.75;
/** A pointer that moved less than this many pixels tapped. */
const TAP_SLOP = 6;

interface ViewportProps {
  sha: string;
  pins: readonly ShownPin[];
  editing: boolean;
  placing: boolean;
  selected: string | null;
  lampWord: (pin: ShownPin) => string;
  onPlace: (x: number, y: number) => void;
  onMove: (pinId: string, x: number, y: number) => void;
  onSelect: (pinId: string | null) => void;
}

interface Gesture {
  pointers: Map<number, { x: number; y: number }>;
  /** Total movement since the first pointer went down. */
  travel: number;
  /** A pin being dragged (edit mode), with its live place. */
  drag: { id: string; x: number; y: number } | null;
  /** The pin under the first pointer (a tap on it opens or selects it). */
  pin: string | null;
}

/** The image, the pins and the gestures. */
function PlanViewport({
  sha,
  pins,
  editing,
  placing,
  selected,
  lampWord,
  onPlace,
  onMove,
  onSelect,
}: ViewportProps) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const src = useBlobSrc(sha);
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ vw: 0, vh: 0 });
  const [aspect, setAspect] = useState(DEFAULT_ASPECT);
  const [view, setView] = useState<PlanView>({ s: 1, tx: 0, ty: 0 });
  const [dragged, setDragged] = useState<{ id: string; x: number; y: number } | null>(null);
  const gesture = useRef<Gesture>({ pointers: new Map(), travel: 0, drag: null, pin: null });
  const fitted = useRef(false);
  // Arrow keys pressed faster than the replica answers move on from the last place written.
  const keyed = useRef<{ id: string; x: number; y: number; at: number } | null>(null);

  const box: PlanBox = useMemo(
    () => ({ vw: size.vw, vh: size.vh, cw: size.vw, ch: size.vw * aspect }),
    [size, aspect],
  );

  // The viewport's size, and a fit whenever the plan or the size changes.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => setSize({ vw: el.clientWidth, vh: el.clientHeight });
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new plan starts fitted again
  useEffect(() => {
    fitted.current = false;
  }, [sha]);
  useEffect(() => {
    if (box.vw <= 0) return;
    setView((v) => (fitted.current ? clampView(v, box) : fitView(box)));
    fitted.current = true;
  }, [box]);

  // ctrl + wheel (and a trackpad pinch, which the browser sends as one) zooms at the cursor; a
  // plain wheel scrolls the page as usual.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY / 200);
      setView((v) => zoomAt(v, box, factor, e.clientX - r.left, e.clientY - r.top));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [box]);

  const local = useCallback((e: { clientX: number; clientY: number }) => {
    const r = viewport.current?.getBoundingClientRect();
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
  }, []);

  function down(e: PointerEvent<HTMLDivElement>): void {
    const g = gesture.current;
    if (g.pointers.size === 0) {
      g.travel = 0;
      g.drag = null;
      const pinEl = (e.target as HTMLElement).closest?.("[data-pin-id]");
      g.pin = pinEl?.getAttribute("data-pin-id") ?? null;
      if (editing && g.pin) {
        const pin = pins.find((p) => p.id === g.pin);
        if (pin) g.drag = { id: pin.id, x: pin.x, y: pin.y };
      }
    }
    g.pointers.set(e.pointerId, local(e));
    viewport.current?.setPointerCapture?.(e.pointerId);
  }

  function move(e: PointerEvent<HTMLDivElement>): void {
    const g = gesture.current;
    const before = g.pointers.get(e.pointerId);
    if (!before) return;
    const now = local(e);
    const others = [...g.pointers.entries()].filter(([id]) => id !== e.pointerId);
    const other = others[0]?.[1];
    if (other) {
      // Two fingers: zoom by the change of their distance at their midpoint, pan with it.
      const d0 = Math.hypot(before.x - other.x, before.y - other.y);
      const d1 = Math.hypot(now.x - other.x, now.y - other.y);
      const mid0 = { x: (before.x + other.x) / 2, y: (before.y + other.y) / 2 };
      const mid1 = { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 };
      g.travel += Math.abs(d1 - d0) + Math.hypot(mid1.x - mid0.x, mid1.y - mid0.y);
      g.drag = null;
      setDragged(null);
      setView((v) => {
        const zoomed = d0 > 0 ? zoomAt(v, box, d1 / d0, mid1.x, mid1.y) : v;
        return panBy(zoomed, box, mid1.x - mid0.x, mid1.y - mid0.y);
      });
    } else {
      g.travel += Math.hypot(now.x - before.x, now.y - before.y);
      if (g.drag && g.travel > TAP_SLOP) {
        // Edit mode: the pin follows the finger.
        const p = percentAt(view, box, now.x, now.y);
        g.drag = { ...g.drag, x: p.x, y: p.y };
        setDragged(g.drag);
      } else if (!g.drag) {
        setView((v) => panBy(v, box, now.x - before.x, now.y - before.y));
      }
    }
    g.pointers.set(e.pointerId, now);
  }

  function up(e: PointerEvent<HTMLDivElement>): void {
    const g = gesture.current;
    const at = g.pointers.get(e.pointerId) ?? local(e);
    const last = g.pointers.size === 1;
    g.pointers.delete(e.pointerId);
    if (!last) return;
    if (g.drag && g.travel > TAP_SLOP) {
      onMove(g.drag.id, g.drag.x, g.drag.y);
    } else if (g.travel <= TAP_SLOP) {
      if (g.pin) {
        if (editing) onSelect(g.pin);
        else {
          const pin = pins.find((p) => p.id === g.pin);
          if (pin) navigate(`/assets/${pin.asset_id}`);
        }
      } else if (editing && placing) {
        const p = percentAt(view, box, at.x, at.y);
        onPlace(p.x, p.y);
      } else if (editing) {
        onSelect(null);
      }
    }
    g.drag = null;
    setDragged(null);
  }

  function cancel(e: PointerEvent<HTMLDivElement>): void {
    gesture.current.pointers.delete(e.pointerId);
    gesture.current.drag = null;
    setDragged(null);
  }

  function key(e: KeyboardEvent<HTMLButtonElement>, pin: ShownPin): void {
    if (!editing) return;
    const step = e.shiftKey ? 5 : 1;
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = delta[e.key];
    if (!d) return;
    e.preventDefault();
    onSelect(pin.id);
    const last = keyed.current;
    const from = last && last.id === pin.id && Date.now() - last.at < 2000 ? last : pin;
    const x = Math.min(100, Math.max(0, from.x + d[0]));
    const y = Math.min(100, Math.max(0, from.y + d[1]));
    keyed.current = { id: pin.id, x, y, at: Date.now() };
    onMove(pin.id, x, y);
  }

  const zoomButton = (factor: number) => {
    setView((v) => zoomAt(v, box, factor, box.vw / 2, box.vh / 2));
  };

  return (
    <div className="floor-plan__frame">
      <div
        ref={viewport}
        className={editing && placing ? "floor-plan__viewport is-placing" : "floor-plan__viewport"}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={cancel}
        data-testid="plan-viewport"
        data-scale={view.s.toFixed(2)}
      >
        <div
          className="floor-plan__canvas"
          style={{
            width: `${box.cw}px`,
            height: `${box.ch}px`,
            transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.s})`,
          }}
        >
          {src ? (
            <img
              src={src}
              alt={t`Floor plan`}
              className="floor-plan__image"
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0) setAspect(img.naturalHeight / img.naturalWidth);
              }}
              data-testid="plan-image"
            />
          ) : (
            <p className="ui-muted floor-plan__loading">
              <Trans>Loading the plan…</Trans>
            </p>
          )}
          {pins.map((pin) => {
            const place = dragged?.id === pin.id ? dragged : pin;
            const word = lampWord(pin);
            return (
              <button
                key={pin.id}
                type="button"
                className={selected === pin.id ? "floor-plan__pin is-selected" : "floor-plan__pin"}
                style={{
                  left: `${place.x}%`,
                  top: `${place.y}%`,
                  transform: `translate(-50%, -50%) scale(${1 / view.s})`,
                }}
                data-pin-id={pin.id}
                data-lamp={pin.lamp}
                data-testid="plan-pin"
                aria-label={`${pinName(pin.asset)}: ${word}`}
                aria-pressed={editing ? selected === pin.id : undefined}
                onKeyDown={(e) => key(e, pin)}
                onClick={(e) => {
                  // A pointer tap is handled on pointer up; Enter / Space come here with detail 0.
                  if (e.detail !== 0) return;
                  if (editing) onSelect(pin.id);
                  else navigate(`/assets/${pin.asset_id}`);
                }}
              >
                <Lamp state={pin.lamp === "off" ? "run" : pin.lamp} lit={pin.lamp !== "off"} />
                <span className="floor-plan__pin-label ui-mono">
                  {pin.asset.code ?? pin.asset.name}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="floor-plan__zoom">
        <Button size="sm" onClick={() => zoomButton(1.5)} aria-label={t`Zoom in`}>
          +
        </Button>
        <Button size="sm" onClick={() => zoomButton(1 / 1.5)} aria-label={t`Zoom out`}>
          −
        </Button>
        <Button size="sm" onClick={() => setView(fitView(box))} data-testid="plan-fit">
          <Trans>Fit</Trans>
        </Button>
      </div>
    </div>
  );
}
