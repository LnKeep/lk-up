// The demo plant's failure codes (contracts §55; §33, §49): the starter set, loaded at the plant's
// set-up with the very ids a manager's "Load the starter set" derives (so the button stays hidden
// on the demo and a second load converges), and the problem, cause and action codes of every work
// order the history finishes. The codes come from FC's own random stream — a PRNG seeded per work
// order from the plan's seed and the work order's id — never from the plan's stream, so every other
// op of the plan, and every golden report of §49 but the reliability block, stays as it was.

import { createHash } from "node:crypto";
import {
  type FailureCodeKind,
  STARTER_CODE_TIME,
  STARTER_FAILURE_CODES,
  starterCodeKey,
} from "@lkup/schema";
import { mulberry32 } from "@lkup/sync";
import { derivedUlid } from "../sync/pm.ts";

/** The id of a starter code: the same on every server and device (contracts §55). */
export function starterCodeId(kind: FailureCodeKind, code: string): string {
  return derivedUlid(STARTER_CODE_TIME, starterCodeKey(kind, code));
}

/** One op of the demo plan (the shape of `DemoOp` in plan.ts). */
export interface FailureCodeOp {
  entity: string;
  entity_id: string;
  kind: "create";
  payload: Record<string, unknown>;
  op_id: string;
}

/** The thirty creates of the starter set, dated `at` (the plant's set-up), in the set's order. */
export function planFailureCodes(seed: number, at: number): FailureCodeOp[] {
  return STARTER_FAILURE_CODES.map((c) => ({
    entity: "failure_code",
    entity_id: starterCodeId(c.kind, c.code),
    kind: "create",
    payload: {
      kind: c.kind,
      code: c.code,
      name: c.name,
      active: true,
      created_at: at,
      updated_at: at,
    },
    op_id: derivedUlid(at, `demo|${seed}|op|failure_code|${c.kind}|${c.code}`),
  }));
}

/** Which codes a finished work order of each category is likely to carry. */
const BY_CATEGORY: Record<string, Record<FailureCodeKind, readonly string[]>> = {
  mechanical: {
    problem: ["BRD", "NOI", "VIB", "VIB", "OAD", "STD", "LEA"],
    cause: ["WEA", "WEA", "MIS", "LUB", "CON", "OVL", "UNK"],
    action: ["REP", "REP", "RPR", "ADJ", "LBR", "TGT"],
  },
  electrical: {
    problem: ["ELF", "ELF", "FTS", "SPS", "OHT", "BRD"],
    cause: ["SUP", "WEA", "CON", "OVL", "UNK", "DES"],
    action: ["REP", "RPR", "RST", "RST", "INS", "MOD"],
  },
  pneumatic: {
    problem: ["LEA", "LEA", "OAD", "SPS", "BRD", "FTS"],
    cause: ["WEA", "WEA", "CON", "MIS", "UNK"],
    action: ["REP", "ADJ", "TGT", "CLN", "RPR"],
  },
  cleaning: {
    problem: ["OAD", "SPS", "BRD"],
    cause: ["CON", "CON", "OPE", "MNT"],
    action: ["CLN", "CLN", "ADJ", "INS"],
  },
  safety: {
    problem: ["STD", "SPS", "OAD"],
    cause: ["OPE", "WEA", "DES", "MNT"],
    action: ["RPR", "ADJ", "MOD", "INS"],
  },
};
const FALLBACK: Record<FailureCodeKind, readonly string[]> = {
  problem: ["BRD"],
  cause: ["UNK"],
  action: ["RPR"],
};

/** A 32-bit seed from the plan's seed and a key: FC's own stream per work order. */
function streamSeed(seed: number, key: string): number {
  return createHash("sha256").update(`fc|${seed}|${key}`).digest().readUInt32LE(0);
}

/**
 * The codes a work order finished at Done carries (contracts §55): about one in ten was finished
 * without codes (the "No code" of the reports); the rest get a problem, a cause and an action
 * of its category. Deterministic in the seed and the work order's id alone.
 */
export function doneCodes(
  seed: number,
  workOrderId: string,
  category: string,
): { problem_code_id?: string; cause_code_id?: string; action_code_id?: string } {
  const rng = mulberry32(streamSeed(seed, workOrderId));
  if (rng.chance(0.1)) return {};
  const lists = BY_CATEGORY[category] ?? FALLBACK;
  const pick = (kind: FailureCodeKind) => starterCodeId(kind, rng.pick(lists[kind]));
  return {
    problem_code_id: pick("problem"),
    cause_code_id: pick("cause"),
    action_code_id: pick("action"),
  };
}
