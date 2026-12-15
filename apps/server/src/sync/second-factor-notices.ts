// The second factor's mail to the person (contracts §121.11) and the sweep of the half sessions that
// ended on a wrong answer (contracts §121.6). A half session that heard at least one wrong code and
// ended without a right proof — its answers used up, or it expired — is told to the person once:
// «someone entered your password and then a wrong sign-in code». A typo followed by the right code
// in the same half session tells nobody (a notice on every honest typo teaches people to ignore
// it); at most one such mail per person per 24 hours. The sweep runs every minute, and the route
// runs it at once when the last answer of a half session is spent, so the mail is at most a few
// minutes late. Wrong answers on the account routes (a session is present) send no such mail.
//
// Imports the runtime as a type only: the runtime builds the sweep, the routes use the mail.

import { notifyLocale, type SecondFactorEvent, secondFactorMessage } from "./notify-texts.ts";
import type { SyncRuntime } from "./runtime.ts";

/** How often the sweep runs. */
export const FACTOR_SWEEP_MS = 60_000;

/** Queues the security mail of an event for a person: SMTP on and an address on record, else nothing. */
export function mailFactorEvent(
  runtime: SyncRuntime,
  personId: string,
  event: SecondFactorEvent,
): boolean {
  const state = runtime.authority.store.get("person", personId);
  if (state?.cls !== "editable" || state.fields.deleted_at) return false;
  const email = typeof state.fields.email === "string" ? state.fields.email.trim() : "";
  if (email === "") return false;
  const name = typeof state.fields.name === "string" ? state.fields.name : "";
  const locale = typeof state.fields.locale === "string" ? state.fields.locale : null;
  const message = secondFactorMessage(notifyLocale(locale), name, event);
  return runtime.email.queueMessage({ to: email, ...message });
}

export interface FactorNoticesOptions {
  /** The sweep's period; 0 = no timer (tests call `sweep()`). */
  intervalMs?: number;
  log?: (message: string) => void;
}

export class FactorNotices {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly runtime: SyncRuntime,
    private readonly opts: FactorNoticesOptions = {},
  ) {}

  start(): void {
    const interval = this.opts.intervalMs ?? FACTOR_SWEEP_MS;
    if (this.timer || interval <= 0) return;
    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch (err) {
        this.opts.log?.(`second factor: the sweep failed: ${String(err)}`);
      }
    }, interval);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Tells the people whose half sessions ended on a wrong answer (mail and one audit row each) and
   * prunes the rows long expired. Returns how many notices were issued.
   */
  sweep(): number {
    const rt = this.runtime;
    if (rt.restoring) return 0;
    const notices = rt.secondFactor.takeNotices();
    for (const n of notices) {
      if (!rt.livePerson(n.person_id)) continue;
      const mailed = mailFactorEvent(rt, n.person_id, {
        event: "factor_failed",
        when: n.wrong_at,
        ip: n.wrong_ip,
      });
      rt.audit({
        who: n.person_id,
        what: "second_factor_failed_notice",
        ip: n.wrong_ip,
        detail: { mailed },
      });
    }
    return notices.length;
  }
}
