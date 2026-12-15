// A rendered-app rig for the sync UI tests: an in-process authority on the real matrix, a memory
// database whose node is already enrolled and signed in, and the provider wired to both without a
// live channel.

import { I18nProvider } from "@lingui/react";
import { META, MemoryClientDb, PersistentClientNode } from "@lkup/db-client";
import { type Authority, type Op, schemaRegistry, testkit } from "@lkup/sync";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { i18n } from "../i18n.ts";
import { setSessionToken } from "../lib/session.ts";
import { SyncProvider } from "../sync/context.tsx";
import { InProcessTransport } from "../sync/in-process.ts";
import { SyncLoop } from "../sync/loop.ts";

const { actor, createStand, createTestNode, enrol, pushAccepted, SITE_1, SITE_2 } = testkit;

export { SITE_1, SITE_2 };

export interface RigFlags {
  /** Every call fails with a network error. */
  offline: boolean;
  /** Every call fails with `403 node_forgotten` (tails §10). */
  forgotten: boolean;
  /** Every call fails with `403 node_revoked`. */
  revoked: boolean;
  /** Every call fails with `401 person_removed` (contracts §127.4). */
  removed: boolean;
  /** The server's `min_client_version`: every call fails with 426 while the app is older (§7). */
  minClientVersion: string | null;
  /** The server's log floor: a pull below it fails with `409 log_pruned` (§11). */
  logFloor: number;
}

export interface RigOptions {
  role?: "manager" | "technician" | "operator" | "viewer";
  /**
   * Contracts §68.2: the person's role per site (`SITE_1`, `SITE_2`); `role` is then the highest of
   * them. Default: `role` on `SITE_1` only.
   */
  siteRoles?: Readonly<Record<string, "manager" | "technician" | "operator" | "viewer">>;
  /** `offline_limit_s` the server reports (§9); the rig stamps `last_contact_at` = now. */
  offlineLimitS?: number;
  /**
   * The stand's system writes past the matrix like the server's instance-signed ops, so a test
   * can seed what only the server creates (notifications, contracts §25).
   */
  systemWrites?: boolean;
  /**
   * `false` leaves the node paired and signed in but never synced — no bootstrap, no epoch — for
   * the "Waiting for the first sync" view (contracts §45). Default: one round before the rig
   * is handed over.
   */
  bootstrap?: boolean;
}

export interface Rig {
  authority: Authority;
  /** The authority with its first admin ("system"): writes by someone other than the rig person. */
  stand: testkit.Stand;
  clock: testkit.ManualClock;
  db: MemoryClientDb;
  node: PersistentClientNode;
  transport: InProcessTransport;
  loop: SyncLoop;
  flags: RigFlags;
  person: ReturnType<typeof actor>;
  /**
   * The ops the app's node still has queued, read from `db`. `App` opens its own
   * `PersistentClientNode` on that database, so `node.pendingOps()` (the rig's instance) never
   * sees a write made through a page: waiting on it passes at once, while the app's push may be
   * half committed on the authority (one op in, the next one still being verified). For "nothing
   * was written" read `db.outbox()` instead: confirmed rows stay there, pending ones leave.
   */
  appPending: () => Promise<Op[]>;
  App: (props: { children: ReactNode; path?: string; signIn?: ReactNode }) => ReactNode;
}

export async function createRig(
  seed: number,
  roleOrOptions: RigOptions["role"] | RigOptions = "manager",
): Promise<Rig> {
  const options: RigOptions =
    typeof roleOrOptions === "string" ? { role: roleOrOptions } : roleOrOptions;
  const role = options.role ?? "manager";
  const stand = await createStand({ seed, systemWrites: options.systemWrites });
  const { authority, clock } = stand;
  const person = options.siteRoles
    ? {
        ...actor(`p${seed}`, role, Object.keys(options.siteRoles)),
        site_roles: { ...options.siteRoles },
      }
    : actor(`p${seed}`, role, [SITE_1]);
  const db = new MemoryClientDb();
  const node = await PersistentClientNode.open({ db, policies: schemaRegistry(), clock });
  await enrol(stand, {
    ...(await createTestNode({ seed: seed + 500, actor: person, clock })),
    node_id: node.node_id,
    keys: node.keys,
  });
  const flags: RigFlags = {
    offline: false,
    forgotten: false,
    revoked: false,
    removed: false,
    minClientVersion: null,
    logFloor: 0,
  };
  const transport = new InProcessTransport(authority, node.node_id, {
    personId: person.actor_id,
    invites: new Set(["INVITE-1"]),
    offline: () => flags.offline,
    forgotten: () => flags.forgotten,
    revoked: () => flags.revoked,
    removed: () => flags.removed,
    minClientVersion: () => flags.minClientVersion,
    logFloor: () => flags.logFloor,
    offlineLimitS: () => options.offlineLimitS ?? 0,
  });
  const pair = await transport.pair({
    code: "INVITE-1",
    node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "browser" },
  });
  setSessionToken(pair.token);
  await node.signIn(person.actor_id);
  await node.setMeta(META.offline_limit_s, String(pair.offline_limit_s ?? 0));
  await node.setMeta(META.last_contact_at, String(clock.now()));
  const loop = new SyncLoop({ node, transport, timerMs: 0 });
  if (options.bootstrap !== false) await loop.syncNow();
  const App = ({
    children,
    path = "/",
    signIn = <h1>Sign-in page</h1>,
  }: {
    children: ReactNode;
    path?: string;
    signIn?: ReactNode;
  }) => (
    <I18nProvider i18n={i18n}>
      <SyncProvider
        runtime={{ db, transport, policies: schemaRegistry(), live: null, timerMs: 0, clock }}
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/sign-in" element={signIn} />
            <Route path="*" element={children} />
          </Routes>
        </MemoryRouter>
      </SyncProvider>
    </I18nProvider>
  );
  const appPending = async () =>
    (await db.outbox()).filter((r) => r.status === "pending").map((r) => r.op);
  return { authority, stand, clock, db, node, transport, loop, flags, person, appPending, App };
}

/** The updates that take a fresh (open) work order to `status` along `WO_TRANSITIONS`. */
const STATUS_PATH: Record<string, string[]> = {
  open: [],
  in_progress: ["in_progress"],
  on_hold: ["in_progress", "on_hold"],
  done: ["in_progress", "done"],
  closed: ["in_progress", "done", "closed"],
};

/**
 * A work order created by the stand's system admin (not by this node), accepted by the server and
 * pulled into the rig's database; `extra` completes the payload (`assignee_id`, `priority`, ...).
 * A `status` other than `open` is reached through the status machine (the authority insists on
 * `open` at creation): one update per step, `hold_reason` on the hold.
 */
export async function seedWorkOrder(
  rig: Rig,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const { status = "open", hold_reason = "other", ...fields } = extra;
  const ops = [
    await system.op("work_order", id, "create", {
      title: "pump",
      status: "open",
      site_id: SITE_1,
      ...fields,
    }),
  ];
  for (const step of STATUS_PATH[String(status)] ?? []) {
    const patch: Record<string, unknown> = { status: step };
    if (step === "on_hold") patch.hold_reason = hold_reason;
    ops.push(await system.op("work_order", id, "update", patch));
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** A work order created by this node and confirmed by the server. */
export async function createWorkOrder(rig: Rig): Promise<string> {
  const op = await rig.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { title: "pump", status: "open", site_id: SITE_1 },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return op.entity_id;
}

/** A status transition the server refuses, so it lands in Needs attention. */
export async function createRejected(rig: Rig, workOrderId: string, status: string): Promise<void> {
  await rig.node.localWrite({
    entity: "work_order",
    entity_id: workOrderId,
    kind: "update",
    payload: { status },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
}
