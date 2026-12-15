// Failure codes (contracts §55; plan 6.1 П1; parity A4 "failure codes + RCA"): the starter set a
// manager loads with one button — thirty-one codes, ISO 14224-lite (eleven problems, ten causes, ten
// actions; `NFF` came with contracts §144) — the key its derived ids come from, and which work-order
// column carries which kind. The table stores the English names; the web translates a starter code's
// name through lingui until someone edits it.

import { FAILURE_CODE_KINDS } from "./tables/failure-codes.ts";
import type { FailureCodeKind } from "./zod/failure-codes.ts";

export { FAILURE_CODE_KINDS };

export interface StarterCode {
  kind: FailureCodeKind;
  code: string;
  /** The English name the row is created with. */
  name: string;
}

/** The starter set, in the order the settings list it: problems, causes, actions. */
export const STARTER_FAILURE_CODES: readonly StarterCode[] = [
  { kind: "problem", code: "BRD", name: "Breakdown" },
  { kind: "problem", code: "NOI", name: "Abnormal noise" },
  { kind: "problem", code: "VIB", name: "Vibration" },
  { kind: "problem", code: "OHT", name: "Overheating" },
  { kind: "problem", code: "LEA", name: "Leakage" },
  { kind: "problem", code: "ELF", name: "Electrical fault" },
  { kind: "problem", code: "FTS", name: "Fails to start" },
  { kind: "problem", code: "SPS", name: "Spurious stop" },
  { kind: "problem", code: "OAD", name: "Out of adjustment" },
  { kind: "problem", code: "STD", name: "Structural damage" },
  { kind: "problem", code: "NFF", name: "No fault found" },
  { kind: "cause", code: "WEA", name: "Wear" },
  { kind: "cause", code: "MIS", name: "Misalignment" },
  { kind: "cause", code: "LUB", name: "Lubrication" },
  { kind: "cause", code: "CON", name: "Contamination" },
  { kind: "cause", code: "OVL", name: "Overload" },
  { kind: "cause", code: "SUP", name: "Power supply" },
  { kind: "cause", code: "OPE", name: "Operating error" },
  { kind: "cause", code: "MNT", name: "Maintenance error" },
  { kind: "cause", code: "DES", name: "Design" },
  { kind: "cause", code: "UNK", name: "Unknown" },
  { kind: "action", code: "REP", name: "Replace" },
  { kind: "action", code: "RPR", name: "Repair" },
  { kind: "action", code: "ADJ", name: "Adjust" },
  { kind: "action", code: "CLN", name: "Clean" },
  { kind: "action", code: "LBR", name: "Lubricate" },
  { kind: "action", code: "TGT", name: "Tighten" },
  { kind: "action", code: "RST", name: "Reset" },
  { kind: "action", code: "MOD", name: "Modify" },
  { kind: "action", code: "INS", name: "Inspect only" },
  { kind: "action", code: "NON", name: "No action" },
];

/**
 * The key a starter code's id derives from (`derivedUlid(STARTER_CODE_TIME, key)`): two managers
 * loading the set offline propose the same ids, so the second set is refused `already_exists`
 * instead of doubling the list; the demo plant uses the same ids.
 */
export function starterCodeKey(kind: FailureCodeKind, code: string): string {
  return `failure_code|starter|${kind}|${code}`;
}

/** The time part of every starter code's id: fixed, so the ids are the same on every device. */
export const STARTER_CODE_TIME = Date.UTC(2026, 8, 29);

/** The work-order column that carries each kind (contracts §55). */
export const WO_CODE_FIELDS = {
  problem: "problem_code_id",
  cause: "cause_code_id",
  action: "action_code_id",
} as const satisfies Record<FailureCodeKind, string>;

export type WoCodeField = (typeof WO_CODE_FIELDS)[FailureCodeKind];

/** The kind a work-order column carries, or null for another column. */
export function codeKindOfField(field: string): FailureCodeKind | null {
  for (const kind of FAILURE_CODE_KINDS) if (WO_CODE_FIELDS[kind] === field) return kind;
  return null;
}

/** The starter code with this kind and code, if it is one (the web translates its name). */
export function starterCodeOf(kind: string, code: string): StarterCode | undefined {
  return STARTER_FAILURE_CODES.find((c) => c.kind === kind && c.code === code);
}
