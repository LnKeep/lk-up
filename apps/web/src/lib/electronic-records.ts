// Electronic records mode on the screens (contracts §108; plan 6.1 П3, 21 CFR Part 11 ready): the
// switch in `org.settings.electronic_records`, the meanings of a signature («Performed by» …),
// the password confirmation at signing (`POST /api/esign/proof`) and the paths of the audit trail
// export (admins). The reason dialog itself lives in the sync layer (`sync/context.tsx`).

import { electronicRecordsOn, SIGNATURE_MEANINGS, type SignatureMeaning } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useLive } from "../sync/replica.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";
import { pdfLang } from "./wo-pdf.ts";

export { SIGNATURE_MEANINGS, type SignatureMeaning };

/** Whether the organization has electronic records mode on (the live `org` row). */
export function electronicRecordsOnFor(org: EditableState | undefined): boolean {
  return org ? electronicRecordsOn(org.fields.settings) : false;
}

/** The mode, read from this device's view. */
export function useElectronicRecords(): boolean {
  return electronicRecordsOnFor(useLive("org")[0]);
}

/** `settings` with the switch set (`true`) or taken out (off); null when nothing is left. */
export function withElectronicRecords(
  settings: Record<string, unknown>,
  on: boolean,
): Record<string, unknown> | null {
  const next = { ...settings };
  delete next.electronic_records;
  if (on) next.electronic_records = true;
  return Object.keys(next).length > 0 ? next : null;
}

/** What `POST /api/esign/proof` answers. */
export interface SignatureProof {
  proof_id: string;
  meaning: SignatureMeaning;
  expires_at: number;
}

/** A refusal of the proof route: the HTTP status and the server's code (or `offline`). */
export class EsignError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = "EsignError";
    this.status = status;
    this.code = code;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Asks the server to check the signer's password for one signature item (contracts §108.5); the
 * answer's `proof_id` rides with the signature answer. Throws `EsignError` (`wrong_password`,
 * `no_password`, `too_many_attempts`, `mode_off`, `not_signature`, `offline` …).
 */
export async function requestSignatureProof(
  body: { work_order_id: string; item_id: string; asset_id?: string | null; password: string },
  fetchFn: FetchLike = (input, init) => fetch(input, init),
): Promise<SignatureProof> {
  let res: Response;
  try {
    res = await fetchFn(apiUrl("/api/esign/proof"), {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new EsignError(0, "offline");
  }
  if (!res.ok) {
    let code = `http_${res.status}`;
    try {
      const err = (await res.json()) as { error?: unknown };
      if (typeof err.error === "string") code = err.error;
    } catch {
      // no JSON body
    }
    throw new EsignError(res.status, code);
  }
  return (await res.json()) as SignatureProof;
}

/** `/api/admin/audit/work-orders/<id>.<csv|pdf>?lang=…` (contracts §108.7). */
export function workOrderAuditPath(id: string, format: "csv" | "pdf", locale: string): string {
  return `/api/admin/audit/work-orders/${encodeURIComponent(id)}.${format}?lang=${pdfLang(locale)}`;
}

/** `/api/admin/audit/export.<csv|pdf>?from=…&to=…&lang=…` (contracts §108.7). */
export function periodAuditPath(
  from: number,
  to: number,
  format: "csv" | "pdf",
  locale: string,
): string {
  const q = new URLSearchParams({ from: String(from), to: String(to), lang: pdfLang(locale) });
  return `/api/admin/audit/export.${format}?${q.toString()}`;
}

/**
 * The period of two `YYYY-MM-DD` days on this device's calendar: from the start of the first to
 * the last millisecond of the second; null when either is missing or they are the wrong way round.
 */
export function periodOf(fromDay: string, toDay: string): { from: number; to: number } | null {
  const re = /^(\d{4})-(\d{2})-(\d{2})$/;
  const a = re.exec(fromDay);
  const b = re.exec(toDay);
  if (!a || !b) return null;
  const from = new Date(Number(a[1]), Number(a[2]) - 1, Number(a[3])).getTime();
  const to = new Date(Number(b[1]), Number(b[2]) - 1, Number(b[3]) + 1).getTime() - 1;
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? { from, to } : null;
}
