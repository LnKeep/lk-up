// The sync rig for the admin screens: like `sync-rig.tsx` but the signed-in person has any role
// (admin by default, on both stand sites), the router takes real routes (`/settings/people/:id`)
// and the admin API client runs over a fake `fetch` the test scripts.

import { I18nProvider } from "@lingui/react";
import { MemoryClientDb, PersistentClientNode } from "@lkup/db-client";
import type { Role } from "@lkup/schema";
import { type Authority, schemaRegistry, testkit } from "@lkup/sync";
import type { ReactNode } from "react";
import { type Location, MemoryRouter, Route, Routes } from "react-router";
import { i18n } from "../i18n.ts";
import { AdminApi, AdminApiContext } from "../lib/admin.ts";
import { setSessionToken } from "../lib/session.ts";
import { SyncProvider } from "../sync/context.tsx";
import { type InProcessOptions, InProcessTransport } from "../sync/in-process.ts";
import { SyncLoop } from "../sync/loop.ts";

const { actor, createStand, createTestNode, enrol, SITE_1, SITE_2 } = testkit;

export { SITE_1, SITE_2 };

export interface FakeCall {
  method: string;
  path: string;
  body: unknown;
}

export type FakeReply = { status: number; body?: unknown } | undefined;

/** A scripted `fetch`: the handler answers by method and path; every call is recorded. */
export function fakeFetch(handler: (call: FakeCall) => FakeReply): {
  fetch: typeof fetch;
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: FakeCall = {
      method: init?.method ?? "GET",
      path: url.replace(/^https?:\/\/[^/]+/, ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const reply = handler(call) ?? { status: 404, body: { error: "not_found" } };
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.body === undefined ? {} : { "content-type": "application/json" },
    });
  };
  return { fetch: fetchFn, calls };
}

export interface AdminRig {
  authority: Authority;
  clock: testkit.ManualClock;
  db: MemoryClientDb;
  node: PersistentClientNode;
  transport: InProcessTransport;
  loop: SyncLoop;
  flags: { offline: boolean };
  person: ReturnType<typeof actor>;
  /** The stand's first admin, standing in for the server's instance (`systemWrites`). */
  system: testkit.TestNode;
  calls: FakeCall[];
  /** `path` may carry router state (`{ pathname, state }`), as the return from the provider's page does (contracts §120.12). */
  App: (props: {
    children?: ReactNode;
    path?: string | Partial<Location>;
    routes?: ReactNode;
  }) => ReactNode;
}

export interface AdminRigOptions {
  role?: Role;
  sites?: string[];
  /** Answers the admin API calls; unanswered calls are 404. */
  api?: (call: FakeCall) => FakeReply;
  /** The system's ops pass past the matrix like the server's instance-signed ops (contracts §99). */
  systemWrites?: boolean;
  /** The emulated single sign-on routes (contracts §120.2, §120.8); absent = `404 sso_off`. */
  sso?: InProcessOptions["sso"];
}

export async function createAdminRig(seed: number, opts: AdminRigOptions = {}): Promise<AdminRig> {
  const stand = await createStand({ seed, systemWrites: opts.systemWrites });
  const { authority, clock } = stand;
  const person = actor(`a${seed}`, opts.role ?? "admin", opts.sites ?? [SITE_1, SITE_2]);
  const db = new MemoryClientDb();
  const node = await PersistentClientNode.open({ db, policies: schemaRegistry(), clock });
  await enrol(stand, {
    ...(await createTestNode({ seed: seed + 500, actor: person, clock })),
    node_id: node.node_id,
    keys: node.keys,
  });
  const flags = { offline: false };
  const transport = new InProcessTransport(authority, node.node_id, {
    personId: person.actor_id,
    invites: new Set(["INVITE-1"]),
    offline: () => flags.offline,
    sso: opts.sso,
  });
  const pair = await transport.pair({
    code: "INVITE-1",
    node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "browser" },
  });
  setSessionToken(pair.token);
  await node.signIn(person.actor_id);
  const loop = new SyncLoop({ node, transport, timerMs: 0 });
  await loop.syncNow();
  const fake = fakeFetch(opts.api ?? (() => undefined));
  const api = new AdminApi({ fetch: fake.fetch });
  const App = ({
    children,
    path = "/settings",
    routes,
  }: {
    children?: ReactNode;
    path?: string | Partial<Location>;
    routes?: ReactNode;
  }) => (
    <I18nProvider i18n={i18n}>
      <AdminApiContext.Provider value={api}>
        <SyncProvider
          runtime={{ db, transport, policies: schemaRegistry(), live: null, timerMs: 0, clock }}
        >
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/sign-in" element={<h1>Sign-in page</h1>} />
              {routes}
              {children ? <Route path="*" element={children} /> : null}
            </Routes>
          </MemoryRouter>
        </SyncProvider>
      </AdminApiContext.Provider>
    </I18nProvider>
  );
  return {
    authority,
    clock,
    db,
    node,
    transport,
    loop,
    flags,
    person,
    system: stand.system,
    calls: fake.calls,
    App,
  };
}

/** A person with one membership, created by the stand's system admin and confirmed. */
export async function addPerson(
  rig: AdminRig,
  name: string,
  role: Role,
  siteId = SITE_1,
): Promise<string> {
  const personId = rig.node.node.newId();
  await rig.node.localWrite({
    entity: "person",
    entity_id: personId,
    kind: "create",
    payload: { name },
  });
  await rig.node.localWrite({
    entity: "membership",
    kind: "create",
    payload: { person_id: personId, site_id: siteId, role },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return personId;
}
