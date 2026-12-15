// The one storeroom of every site (contracts §35, decision 3 of part VII). A server task, not a
// client's write: two offline devices could otherwise race for "the" storeroom of a site. At start
// (after the first-run seed, before anyone connects), after every accepted `site` create and after a
// restore, the keeper looks at the state and commits one instance-signed `storeroom` create for
// each live site that has none — with an id and an op id derived from the site id, so a repeated
// run, a second runner or a restart proposes the very same op and the authority answers it with
// `op_id_reused` without logging it (and `storeroom_exists` guards the projection besides).

import { STOREROOM_DEFAULT_CODE, STOREROOM_DEFAULT_NAME } from "@lkup/schema";
import {
  type ClockSource,
  type EntityState,
  type PushResult,
  systemClock,
  ulidTime,
} from "@lkup/sync";
import { derivedUlid } from "./pm.ts";
import type { InstanceWrite } from "./runtime.ts";

/** The storeroom a site gets: the time part is the site's, the rest comes from the site id. */
export function storeroomIdOf(siteId: string): string {
  return derivedUlid(ulidTime(siteId), `storeroom|${siteId}`);
}

/** The op id of that storeroom's create: fixed, so a replay is `op_id_reused`. */
export function storeroomCreateOpId(siteId: string): string {
  return derivedUlid(ulidTime(siteId), `storeroom|${siteId}|create`);
}

/** The state the planner reads (the authority's `EntityStore`). */
export interface StoreroomStateView {
  scan(entity: string): Iterable<EntityState>;
}

/**
 * One create per live site without a storeroom row (live or soft-deleted: a deleted row keeps the
 * derived id, and nobody may delete one through the matrix anyway). Pure.
 */
export function planStorerooms(state: StoreroomStateView, now: number): InstanceWrite[] {
  const covered = new Set<string>();
  for (const room of state.scan("storeroom")) {
    if (room.cls !== "editable") continue;
    const site = room.fields.site_id;
    if (typeof site === "string") covered.add(site);
  }
  const writes: InstanceWrite[] = [];
  for (const site of state.scan("site")) {
    if (site.cls !== "editable" || site.fields.deleted_at != null) continue;
    if (covered.has(site.entity_id)) continue;
    writes.push({
      entity: "storeroom",
      entity_id: storeroomIdOf(site.entity_id),
      kind: "create",
      op_id: storeroomCreateOpId(site.entity_id),
      payload: {
        site_id: site.entity_id,
        name: STOREROOM_DEFAULT_NAME,
        code: STOREROOM_DEFAULT_CODE,
        created_at: now,
        updated_at: now,
      },
    });
  }
  return writes;
}

export interface StoreroomKeeperOptions {
  state: () => StoreroomStateView;
  /** Commits instance-signed ops (`SyncRuntime.instanceOps`). */
  push: (writes: readonly InstanceWrite[]) => Promise<PushResult>;
  clock?: ClockSource;
  /** True while the runtime is busy (a restore): runs do nothing. */
  paused?: () => boolean;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
}

export interface StoreroomRunReport {
  created: number;
  refused: Array<{ site_id: string; reason: string }>;
}

export class StoreroomKeeper {
  private readonly opts: StoreroomKeeperOptions;
  private readonly clock: ClockSource;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private closed = false;

  constructor(opts: StoreroomKeeperOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => {});
    this.onError = opts.onError ?? ((err) => console.error("[lkup] storerooms failed:", err));
  }

  /** A run soon (after a site create); triggers in a burst share one run. */
  trigger(): void {
    if (this.closed || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      this.runNow().catch((err) => this.onError(err));
    }, 0);
    this.scheduled.unref?.();
  }

  /** Resolves once no run is scheduled or in progress (tests, restore). */
  async settled(): Promise<void> {
    while (this.scheduled || this.pending > 0) {
      await this.chain;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  stop(): void {
    this.closed = true;
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = null;
  }

  /** One run, after any run in progress: plan, push once. */
  runNow(): Promise<StoreroomRunReport> {
    this.pending += 1;
    const run = this.chain.then(() => this.pass());
    this.chain = run.then(
      () => {
        this.pending -= 1;
      },
      () => {
        this.pending -= 1;
      },
    );
    return run;
  }

  private async pass(): Promise<StoreroomRunReport> {
    const report: StoreroomRunReport = { created: 0, refused: [] };
    if (this.closed || this.opts.paused?.() === true) return report;
    const writes = planStorerooms(this.opts.state(), this.clock.now());
    if (writes.length === 0) return report;
    const res = await this.opts.push(writes);
    const accepted = new Set(res.accepted);
    for (const w of writes) if (accepted.has(w.op_id ?? "")) report.created += 1;
    for (const r of res.rejected) {
      // A repeated op id: this very storeroom was committed before (a restart, another runner).
      if (r.reason === "op_id_reused") continue;
      const write = writes.find((w) => w.op_id === r.op_id);
      const site = String(write?.payload.site_id ?? "?");
      report.refused.push({ site_id: site, reason: r.reason });
      this.log(`storeroom of site ${site}: the create was refused: ${r.reason}`);
    }
    if (report.created > 0) this.log(`storerooms: ${report.created} created`);
    return report;
  }
}
