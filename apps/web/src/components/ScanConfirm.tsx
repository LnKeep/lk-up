// Scan confirmation of presence on the work order page (contracts §89). A work order whose
// `require_scan` asks for it turns Start into **Scan to start** and Done into **Scan to close**:
// the camera opens (the phone app's scanner, or the browser's `BarcodeDetector` in a dialog) and
// only the label of that work order's asset confirms — a round closes on any of its assets, and a
// round's listed asset is scanned before its answers. A scan is one `scan_confirmation` append
// (Start rides in the same `writeMany`). A manager confirms by hand with a reason («Confirm without
// scan…»), from the **Scan at the machine** fact, which also shows each moment: scanned, confirmed
// by hand, waiting, or «Started without scan» / «Done without scan». Soft (the authority refuses
// nothing): a phone of build 21 or older starts and closes without a scan and the fact shows it.

import "./scan-confirm.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canScan, ScannerError, scanQrText } from "@lkup/mobile";
import {
  canWrite,
  type RequireScan,
  SCAN_REASON_MAX,
  type ScanFact,
  type ScanMoment,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { Button, Input, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { useInstanceId } from "../lib/assets.tsx";
import {
  type AnswerGate,
  answerGate,
  closeNeedsScan,
  type LabelRefusal,
  labelConfirms,
  type MomentState,
  type ScanSubject,
  scanFactsOf,
  scanMoments,
  scanPayload,
  startNeedsScan,
} from "../lib/scan-confirm.ts";
import { assetLabel, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";
import { barcodeDetector, WebScanner } from "./AssetScan.tsx";

/** What the page knows about the scans of one work order. */
export interface ScanState {
  subject: ScanSubject;
  facts: ScanFact[];
  /** Start / Done wait for a scan on this device. */
  startNeeds: boolean;
  closeNeeds: boolean;
  /** The labels Done accepts: the main asset and a round's assets not skipped. */
  closeAccepts: string[];
  /** The scan the checklist of one asset waits for (null = the main asset). */
  gate(slotAssetId: string | null): AnswerGate | null;
  /** Whether a listed asset of a round still waits for its scan (null: nothing asked). */
  itemScanned(assetId: string): boolean | null;
  /** The asset's name for the messages. */
  assetName(assetId: string): string;
  /** The reason of the latest live confirmation by hand, per moment. */
  reasons: ReadonlyMap<ScanMoment, string>;
  /** May this person confirm by hand (a manager and up at the work order's site, the matrix)? */
  mayConfirmByHand: boolean;
  /** The append of a scan or a confirmation by hand. */
  write(assetId: string, moment: ScanMoment, manualReason?: string): LocalWrite;
}

/** The scans of a work order; `roundAssets` = the round's listed assets not skipped (contracts §62). */
export function useScan(wo: EditableState, roundAssets: readonly string[]): ScanState {
  const rows = useReplica("scan_confirmation");
  const assets = useLive("asset");
  const actor = useActor();
  const id = wo.entity_id;
  const siteId = fieldString(wo, "site_id") ?? "";
  const main = fieldString(wo, "asset_id");
  const facts = useMemo(() => scanFactsOf(rows, id), [rows, id]);
  const names = useMemo(() => new Map(assets.map((a) => [a.entity_id, assetLabel(a)])), [assets]);
  const reasons = useMemo(() => {
    const out = new Map<ScanMoment, { at: number; reason: string }>();
    for (const r of rows) {
      const f = r.fields;
      if (r.cls !== "row" || r.retracted_by !== null || f.retracts != null) continue;
      if (f.work_order_id !== id || f.manual !== true || typeof f.reason !== "string") continue;
      const moment = f.moment as ScanMoment;
      const at = typeof f.at === "number" ? f.at : 0;
      const seen = out.get(moment);
      if (!seen || at >= seen.at) out.set(moment, { at, reason: f.reason });
    }
    return new Map([...out].map(([m, v]) => [m, v.reason]));
  }, [rows, id]);
  const subject: ScanSubject = {
    status: statusOf(wo),
    require_scan: wo.fields.require_scan,
    asset_id: main,
  };
  const mayConfirmByHand =
    actor !== null &&
    main !== null &&
    canWrite(
      actor,
      "scan_confirmation",
      "append",
      { ...scanPayload({ id, site_id: siteId }, main, "start", "x"), by: actor.person_id },
      undefined,
      { parent: () => ({ id, ...wo.fields }) },
    ).ok;
  const required = subject.require_scan === "start" || subject.require_scan === "both";
  return {
    subject,
    facts,
    startNeeds: startNeedsScan(subject, facts),
    closeNeeds: closeNeedsScan(subject, facts),
    closeAccepts: main ? [main, ...roundAssets.filter((a) => a !== main)] : [],
    gate: (slot) => answerGate(subject, facts, slot),
    itemScanned: (assetId) =>
      main === null || !required ? null : facts.some((f) => f.live && f.asset_id === assetId),
    assetName: (assetId) => names.get(assetId) ?? assetId,
    reasons,
    mayConfirmByHand,
    write: (assetId, moment, manualReason) => ({
      entity: "scan_confirmation",
      kind: "append",
      payload: scanPayload({ id, site_id: siteId }, assetId, moment, manualReason),
    }),
  };
}

/**
 * Contracts §96.4: the «Without scan» chip of a work order list row done without the close scan it
 * asked for (the card's «Done without scan» fact in short).
 */
export function WithoutScanChip() {
  const { t } = useLingui();
  return (
    <span
      className="scan-confirm__chip"
      title={t`Done without scan`}
      data-testid="wo-list-without-scan"
    >
      {t`Without scan`}
    </span>
  );
}

/** The words of `require_scan` for the forms and the card. */
export function useRequireScanLabels(): Record<RequireScan, string> {
  const { t } = useLingui();
  return {
    none: t`Not required`,
    start: t`Before Start`,
    close: t`Before Done`,
    both: t`Before Start and Done`,
  };
}

/** The work order and PM forms' select (contracts §89.2): shown to managers and up only. */
export function RequireScanSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: RequireScan;
  onChange: (value: RequireScan) => void;
  disabled?: boolean;
}) {
  const labels = useRequireScanLabels();
  return (
    <Select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value as RequireScan)}
      disabled={disabled}
      data-testid="require-scan"
    >
      {(Object.keys(labels) as RequireScan[]).map((key) => (
        <option key={key} value={key}>
          {labels[key]}
        </option>
      ))}
    </Select>
  );
}

/**
 * A button that opens the camera and hands back the asset whose label it read, if that label is
 * one of `accepted`; other labels say why they do not count. Without a scanner (a desktop browser
 * without a camera) the button is disabled and says so.
 */
export function ScanButton({
  label,
  accepted,
  expected,
  onConfirmed,
  disabled,
  variant = "primary",
  testId,
  action,
}: {
  label: string;
  accepted: readonly string[];
  /** The name the refusal asks for («Scan the label of Filler 1»). */
  expected: string;
  onConfirmed: (assetId: string) => Promise<void> | void;
  disabled?: boolean;
  variant?: "primary" | "secondary";
  testId: string;
  /** The status action it stands for (`data-action`, like the plain buttons). */
  action?: string;
}) {
  const { t } = useLingui();
  const instanceId = useInstanceId();
  const [webOpen, setWebOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const native = canScan();
  const web = !native && barcodeDetector() !== null;

  const refusal = (why: LabelRefusal): string => {
    switch (why) {
      case "not_label":
        return t`That is not a LineKeeper Up asset label.`;
      case "other_instance":
        return t`This label belongs to another LineKeeper Up server.`;
      default:
        return t`This is the label of another asset. Scan the label of ${expected}.`;
    }
  };

  async function take(text: string): Promise<void> {
    const check = labelConfirms(text, accepted, instanceId);
    if (!check.ok) {
      setError(refusal(check.why));
      return;
    }
    setError(null);
    try {
      await onConfirmed(check.assetId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function scanNative(): Promise<void> {
    setError(null);
    try {
      const text = await scanQrText();
      if (text !== null) await take(text);
    } catch (e) {
      if (e instanceof ScannerError) {
        setError(
          e.reason === "permission"
            ? t`Allow the camera in the phone settings to scan the QR.`
            : t`Scanning is not available on this device.`,
        );
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const can = native || web;
  return (
    <span className="scan-confirm__button">
      <Button
        variant={variant}
        disabled={disabled || !can}
        data-testid={testId}
        data-action={action}
        onClick={() => (native ? void scanNative() : setWebOpen(true))}
      >
        {label}
      </Button>
      {can ? null : (
        <span className="ui-muted scan-confirm__note" data-testid={`${testId}-unavailable`}>
          <Trans>Scanning needs the phone app or a camera that reads QR codes.</Trans>
        </span>
      )}
      {error ? (
        <span className="wo__error" role="alert" data-testid={`${testId}-error`}>
          {error}
        </span>
      ) : null}
      {webOpen ? (
        <WebScanner
          title={<Trans>Scan the label of {expected}</Trans>}
          failedText={
            <Trans>The camera could not be opened. Allow it for this site, then scan again.</Trans>
          }
          onText={(text) => {
            setWebOpen(false);
            void take(text);
          }}
          onClose={() => setWebOpen(false)}
        />
      ) : null}
    </span>
  );
}

/** «Confirm without scan…»: a manager writes the confirmation by hand with a reason. */
export function ConfirmByHand({
  scan,
  assetId,
  moment,
}: {
  scan: ScanState;
  assetId: string;
  moment: ScanMoment;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const reasonId = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!scan.mayConfirmByHand) return null;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (reason.trim() === "") {
      setError(t`Say why it is confirmed without a scan.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write(scan.write(assetId, moment, reason.slice(0, SCAN_REASON_MAX)));
      setOpen(false);
      setReason("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button size="sm" onClick={() => setOpen(true)} data-testid={`scan-by-hand-${moment}`}>
        <Trans>Confirm without scan…</Trans>
      </Button>
    );
  }
  return (
    <form
      className="scan-confirm__by-hand"
      onSubmit={(e) => void submit(e)}
      data-testid="scan-by-hand-form"
    >
      <label className="ui-field__label" htmlFor={reasonId}>
        {t`Why without a scan?`}
      </label>
      <Input
        id={reasonId}
        value={reason}
        maxLength={SCAN_REASON_MAX}
        placeholder={t`Label torn off`}
        disabled={busy}
        invalid={error !== null}
        onChange={(e) => {
          setReason(e.target.value);
          setError(null);
        }}
        data-testid="scan-by-hand-reason"
      />
      <Button type="submit" size="sm" variant="primary" disabled={busy}>
        <Trans>Confirm</Trans>
      </Button>
      <Button size="sm" disabled={busy} onClick={() => setOpen(false)}>
        <Trans>Cancel</Trans>
      </Button>
      {error ? (
        <span className="wo__error" role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}

/** «Scan at the machine» in the card's facts: each moment asked for and how it stands. */
export function ScanFactRow({ scan }: { scan: ScanState }) {
  const { t } = useLingui();
  const moments = scanMoments(scan.subject, scan.facts);
  if (moments.length === 0) return null;
  const main = scan.subject.asset_id as string;
  const reasonOf = (moment: "start" | "close") => scan.reasons.get(moment) ?? "";
  const text = (moment: "start" | "close", state: MomentState): string => {
    if (moment === "start") {
      switch (state) {
        case "scan":
          return t`Scanned at start`;
        case "manual":
          return t`Start confirmed by hand`;
        case "missing":
          return t`Started without scan`;
        default:
          return t`Scan to start`;
      }
    }
    switch (state) {
      case "scan":
        return t`Scanned at close`;
      case "manual":
        return t`Close confirmed by hand`;
      case "missing":
        return t`Done without scan`;
      default:
        return t`Scan to close`;
    }
  };
  return (
    <>
      <dt>{t`Scan at the machine`}</dt>
      <dd className="scan-confirm__fact" data-testid="wo-scan-fact">
        {moments.map(({ moment, state }) => (
          <span
            key={moment}
            className="scan-confirm__moment"
            data-moment={moment}
            data-state={state}
            data-testid="wo-scan-moment"
          >
            <span className={state === "missing" ? "wo__warn" : undefined}>
              {text(moment, state)}
            </span>
            {state === "manual" && reasonOf(moment) !== "" ? (
              <span className="ui-muted"> · {reasonOf(moment)}</span>
            ) : null}
            {state === "waiting" || state === "missing" ? (
              <ConfirmByHand scan={scan} assetId={main} moment={moment} />
            ) : null}
          </span>
        ))}
      </dd>
    </>
  );
}

/**
 * Above the checklist while its answers wait for a scan: on an open work order the start scan of
 * the main asset (the first answer starts it, contracts §60.1), on a round's listed asset that
 * asset's own scan.
 */
export function ScanGatePrompt({
  scan,
  gate,
  mayScan,
}: {
  scan: ScanState;
  gate: AnswerGate;
  mayScan: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const name = scan.assetName(gate.assetId);
  return (
    <div className="scan-confirm__gate" role="status" data-testid="wo-scan-gate">
      <p className="wo__warn">
        {gate.moment === "start" ? (
          <Trans>Scan the label of {name} to start answering.</Trans>
        ) : (
          <Trans>Scan the label of {name} before answering its items.</Trans>
        )}
      </p>
      {mayScan ? (
        <span className="scan-confirm__actions">
          <ScanButton
            label={gate.moment === "start" ? t`Scan to start` : t`Scan ${name}`}
            accepted={[gate.assetId]}
            expected={name}
            testId="wo-scan-gate-button"
            onConfirmed={async (assetId) => {
              await sync.write(scan.write(assetId, gate.moment));
            }}
          />
          <ConfirmByHand scan={scan} assetId={gate.assetId} moment={gate.moment} />
        </span>
      ) : null}
    </div>
  );
}
