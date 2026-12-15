// A rig for the sign-in page: like `sync-rig.tsx`, but nobody is signed in yet — the node is
// enrolled on the in-process authority, the transport knows one invite and one password, and
// the routes mark where a successful sign-in lands.

import { I18nProvider } from "@lingui/react";
import { MemoryClientDb, PersistentClientNode } from "@lkup/db-client";
import type { Role } from "@lkup/schema";
import { type Authority, schemaRegistry, testkit } from "@lkup/sync";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { i18n } from "../i18n.ts";
import { SignInPage } from "../pages/SignInPage.tsx";
import { SsoLinkedNotice, SsoReturnPage } from "../pages/SsoReturnPage.tsx";
import { SyncProvider } from "../sync/context.tsx";
import { type InProcessOptions, InProcessTransport } from "../sync/in-process.ts";

const { actor, createStand, createTestNode, enrol, SITE_1 } = testkit;

export interface SignInRig {
  authority: Authority;
  db: MemoryClientDb;
  node: PersistentClientNode;
  transport: InProcessTransport;
  person: ReturnType<typeof actor>;
  App: (props: { path?: string }) => React.ReactNode;
}

export const RIG_INVITE = "INVITE-1";

export const RIG_LOGIN = "admin@plant.example";
export const RIG_PASSWORD = "first password";

/** Where a scanned invite or plant QR lands (contracts §136.2): the address and the invite it carried. */
function ConnectProbe() {
  const { state } = useLocation();
  const qr = (state as { connectQr?: { url: string; invite?: string } } | null)?.connectQr;
  return <h1>{qr ? `Connect ${qr.url} ${qr.invite ?? "-"}` : "Connect"}</h1>;
}

export async function createSignInRig(
  seed: number,
  opts: {
    role?: Role;
    signInAttempts?: number;
    /** How often the "Ask for access" screen polls (contracts §26); tests shorten it. */
    accessPollMs?: number;
    accessRefusal?: InProcessOptions["accessRefusal"];
    /** Return true and every call fails as if the server could not be reached. */
    offline?: () => boolean;
    /** The emulated second step of a password sign-in (contracts §121.5). */
    secondFactor?: InProcessOptions["secondFactor"];
    /** The emulated single sign-on routes (contracts §120.2); absent = `404 sso_off`. */
    sso?: InProcessOptions["sso"];
  } = {},
): Promise<SignInRig> {
  const stand = await createStand({ seed });
  const { authority, clock } = stand;
  const person = actor(`s${seed}`, opts.role ?? "admin", [SITE_1]);
  const db = new MemoryClientDb();
  const node = await PersistentClientNode.open({ db, policies: schemaRegistry(), clock });
  await enrol(stand, {
    ...(await createTestNode({ seed: seed + 500, actor: person, clock })),
    node_id: node.node_id,
    keys: node.keys,
  });
  const transport = new InProcessTransport(authority, node.node_id, {
    personId: person.actor_id,
    invites: new Set([RIG_INVITE]),
    passwords: new Map([[RIG_LOGIN, RIG_PASSWORD]]),
    signInAttempts: opts.signInAttempts,
    accessRefusal: opts.accessRefusal,
    offline: opts.offline,
    secondFactor: opts.secondFactor,
    sso: opts.sso,
  });
  const App = ({ path = "/sign-in" }: { path?: string }) => (
    <I18nProvider i18n={i18n}>
      <SyncProvider
        runtime={{ db, transport, policies: schemaRegistry(), live: null, timerMs: 0, clock }}
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/sign-in" element={<SignInPage accessPollMs={opts.accessPollMs} />} />
            {/* Contracts §120.12: where the provider's callback lands, and where a flow ends. */}
            <Route path="/sign-in/sso" element={<SsoReturnPage />} />
            <Route
              path="/settings/people/:id"
              element={
                <>
                  <h1>Person</h1>
                  <SsoLinkedNotice />
                </>
              }
            />
            <Route path="/connect" element={<ConnectProbe />} />
            <Route path="/" element={<h1>Home</h1>} />
          </Routes>
        </MemoryRouter>
      </SyncProvider>
    </I18nProvider>
  );
  return { authority, db, node, transport, person, App };
}
