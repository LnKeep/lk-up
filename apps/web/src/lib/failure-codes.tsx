// Failure codes on the device (contracts §55): org-wide reference data read from the replica,
// kept by managers under Settings → Failure codes. A starter code shows its name through lingui
// (EN + ES) while it still carries the English name it was loaded with; an edited one shows what
// was typed. The pickers offer the active codes of a kind as "BRD · Breakdown"; a work order that
// carries an inactive or removed code keeps it as an option until changed.

import { useLingui } from "@lingui/react/macro";
import {
  FAILURE_CODE_KINDS,
  type FailureCodeKind,
  STARTER_CODE_TIME,
  STARTER_FAILURE_CODES,
  type StarterCode,
  starterCodeKey,
  starterCodeOf,
} from "@lkup/schema";
import { derivedUlid, type LocalWrite } from "@lkup/sync";
import { Select } from "@lkup/ui";
import { useEffect, useMemo, useState } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";

export interface FailureCodeRow {
  id: string;
  kind: FailureCodeKind;
  code: string;
  name: string;
  description: string | null;
  active: boolean;
  deleted: boolean;
}

export function isFailureCodeKind(value: unknown): value is FailureCodeKind {
  return typeof value === "string" && (FAILURE_CODE_KINDS as readonly string[]).includes(value);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareCodes(a: FailureCodeRow, b: FailureCodeRow): number {
  return (
    FAILURE_CODE_KINDS.indexOf(a.kind) - FAILURE_CODE_KINDS.indexOf(b.kind) ||
    collator.compare(a.code, b.code) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Codes compare trimmed and in any case, as the authority's `failure_code_duplicate` does. */
export function codeKey(code: string): string {
  return code.trim().toUpperCase();
}

/** A live code of the kind with this code (any case), if any. */
export function findCode(
  rows: readonly FailureCodeRow[],
  kind: FailureCodeKind,
  code: string,
): FailureCodeRow | undefined {
  const key = codeKey(code);
  return rows.find((r) => r.kind === kind && !r.deleted && codeKey(r.code) === key);
}

export interface FailureCodeData {
  /** Every code, deleted ones included, by kind then code. */
  all: FailureCodeRow[];
  byId: Map<string, FailureCodeRow>;
  /** The active, live codes of a kind: what a picker offers. */
  active(kind: FailureCodeKind): FailureCodeRow[];
}

/** The failure codes in the replica's view. */
export function useFailureCodes(): FailureCodeData {
  const states = useReplica("failure_code");
  return useMemo(() => {
    const all: FailureCodeRow[] = [];
    for (const s of states) {
      if (s.cls !== "editable" || !isFailureCodeKind(s.fields.kind)) continue;
      all.push({
        id: s.entity_id,
        kind: s.fields.kind,
        code: fieldString(s, "code") ?? "",
        name: fieldString(s, "name") ?? "",
        description: fieldString(s, "description"),
        active: s.fields.active !== false,
        deleted: s.fields.deleted_at != null,
      });
    }
    all.sort(compareCodes);
    return {
      all,
      byId: new Map(all.map((c) => [c.id, c])),
      active: (kind: FailureCodeKind) =>
        all.filter((c) => c.kind === kind && c.active && !c.deleted),
    };
  }, [states]);
}

/** The Spanish-ready names of the starter set, by `kind|code`. */
function useStarterNames(): Record<string, string> {
  const { t } = useLingui();
  return {
    "problem|BRD": t({ message: "Breakdown", context: "failure code" }),
    "problem|NOI": t`Abnormal noise`,
    "problem|VIB": t`Vibration`,
    "problem|OHT": t`Overheating`,
    "problem|LEA": t`Leakage`,
    "problem|ELF": t`Electrical fault`,
    "problem|FTS": t`Fails to start`,
    "problem|SPS": t`Spurious stop`,
    "problem|OAD": t`Out of adjustment`,
    "problem|STD": t`Structural damage`,
    "problem|NFF": t({ message: "No fault found", context: "failure code" }),
    "cause|WEA": t`Wear`,
    "cause|MIS": t`Misalignment`,
    "cause|LUB": t({ message: "Lubrication", context: "failure code" }),
    "cause|CON": t`Contamination`,
    "cause|OVL": t`Overload`,
    "cause|SUP": t`Power supply`,
    "cause|OPE": t`Operating error`,
    "cause|MNT": t`Maintenance error`,
    "cause|DES": t({ message: "Design", context: "failure code" }),
    "cause|UNK": t({ message: "Unknown", context: "failure code" }),
    "action|REP": t({ message: "Replace", context: "failure code" }),
    "action|RPR": t({ message: "Repair", context: "failure code" }),
    "action|ADJ": t({ message: "Adjust", context: "failure code" }),
    "action|CLN": t({ message: "Clean", context: "failure code" }),
    "action|LBR": t({ message: "Lubricate", context: "failure code" }),
    "action|TGT": t({ message: "Tighten", context: "failure code" }),
    "action|RST": t({ message: "Reset", context: "failure code" }),
    "action|MOD": t({ message: "Modify", context: "failure code" }),
    "action|INS": t`Inspect only`,
    "action|NON": t`No action`,
  };
}

/**
 * A code's name as a person reads it: a starter code that still carries its English name, in the
 * app's language; anything else as typed.
 */
export function useCodeName(): (row: Pick<FailureCodeRow, "kind" | "code" | "name">) => string {
  const names = useStarterNames();
  return (row) => {
    const starter = starterCodeOf(row.kind, row.code);
    if (starter && starter.name === row.name) return names[`${row.kind}|${row.code}`] ?? row.name;
    return row.name;
  };
}

/** "BRD · Breakdown", "BRD · Breakdown (inactive)", "Unknown code" — by id. */
export function useCodeLabel(): (id: string | null | undefined) => string | null {
  const { t } = useLingui();
  const { byId } = useFailureCodes();
  const nameOf = useCodeName();
  return (id) => {
    if (!id) return null;
    const row = byId.get(id);
    if (!row) return t`Unknown code`;
    const label = `${row.code} · ${nameOf(row)}`;
    if (row.deleted) return t`${label} (removed)`;
    return row.active ? label : t`${label} (inactive)`;
  };
}

/** The label of each kind: "Problem code", "Cause code", "Action code". */
export function useCodeKindLabels(): Record<FailureCodeKind, string> {
  const { t } = useLingui();
  return { problem: t`Problem code`, cause: t`Cause code`, action: t`Action code` };
}

/**
 * The pick of a failure code: "No code" plus the active codes of the kind, "BRD · Breakdown"
 * (type the code to jump to it); a current code that is no longer offered stays as an option.
 */
export function FailureCodeSelect({
  id,
  kind,
  value,
  onChange,
  disabled,
  required,
  invalid,
}: {
  id: string;
  kind: FailureCodeKind;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
  invalid?: boolean;
}) {
  const { t } = useLingui();
  const data = useFailureCodes();
  const nameOf = useCodeName();
  const label = useCodeLabel();
  const options = data.active(kind);
  const kept = value !== "" && !options.some((c) => c.id === value);
  return (
    <Select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      invalid={invalid}
      aria-required={required || undefined}
      data-code-kind={kind}
    >
      <option value="">{t`No code`}</option>
      {kept ? <option value={value}>{label(value)}</option> : null}
      {options.map((c) => (
        <option key={c.id} value={c.id}>
          {`${c.code} · ${nameOf(c)}`}
        </option>
      ))}
    </Select>
  );
}

/**
 * The starter set as one batch of creates with derived ids (contracts §55): two managers loading
 * it offline propose the same ids, and the second batch is refused `already_exists` instead of
 * doubling the list. `name` is the English name; the screens translate it. `codes`: the ones to
 * write (default: all) — a plant that loaded an older set gets only what is missing (§144).
 */
export async function starterWrites(
  codes: readonly StarterCode[] = STARTER_FAILURE_CODES,
): Promise<LocalWrite[]> {
  const out: LocalWrite[] = [];
  for (const c of codes) {
    out.push({
      entity: "failure_code",
      entity_id: await derivedUlid(STARTER_CODE_TIME, starterCodeKey(c.kind, c.code)),
      kind: "create",
      payload: { kind: c.kind, code: c.code, name: c.name, active: true },
    });
  }
  return out;
}

/** The derived id of every starter code, by `starterCodeKey`; computed once. */
let starterIds: Promise<ReadonlyMap<string, string>> | null = null;

function starterIdsOf(): Promise<ReadonlyMap<string, string>> {
  starterIds ??= Promise.all(
    STARTER_FAILURE_CODES.map(
      async (c) =>
        [
          starterCodeKey(c.kind, c.code),
          await derivedUlid(STARTER_CODE_TIME, starterCodeKey(c.kind, c.code)),
        ] as const,
    ),
  ).then((pairs) => new Map(pairs));
  return starterIds;
}

/**
 * The starter codes whose derived id is not in the replica (contracts §144): every row counts as
 * present, a removed one too — its id is taken. All of them while the replica holds no code; null
 * until the ids are worked out. Settings → Failure codes offers to add them.
 */
export function useMissingStarterCodes(): readonly StarterCode[] | null {
  const rows = useReplica("failure_code");
  const [ids, setIds] = useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    let live = true;
    void starterIdsOf().then((map) => {
      if (live) setIds(map);
    });
    return () => {
      live = false;
    };
  }, []);
  return useMemo(() => {
    if (rows.length === 0) return STARTER_FAILURE_CODES;
    if (ids === null) return null;
    const present = new Set(rows.map((r) => r.entity_id));
    return STARTER_FAILURE_CODES.filter(
      (c) => !present.has(ids.get(starterCodeKey(c.kind, c.code)) ?? ""),
    );
  }, [rows, ids]);
}
