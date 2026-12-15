// Admin side of the stand (contracts §2.1): the first admin paired with `LKUP_FIRST_INVITE`,
// people and invites, node pairing for the three roles, journal status, snapshot and restore.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EntityState } from "@lkup/sync";
import { expect } from "@playwright/test";
import { ADMIN_FILE, FIRST_INVITE } from "./env.ts";
import { EmulatedNode } from "./node.ts";
import type { SavedNode, Stand } from "./stand.ts";
import type {
  CreateInviteRequest,
  CreateInviteResponse,
  CreatePersonRequest,
  CreatePersonResponse,
  ForgetNodeResponse,
  JournalStatusResponse,
  NodeKind,
  NodesResponse,
  RestoreRequest,
  RestoreResponse,
  SessionRole,
  SnapshotResponse,
} from "./types.ts";

/** Pairs the first admin (a `station` node) with the fixed invite code; used by setup.ts only. */
export async function pairFirstAdmin(stand: Stand): Promise<EmulatedNode> {
  return EmulatedNode.pair(stand, FIRST_INVITE, { kind: "station", label: "e2e admin station" });
}

export function writeAdminFile(saved: SavedNode): void {
  mkdirSync(dirname(ADMIN_FILE), { recursive: true });
  writeFileSync(ADMIN_FILE, JSON.stringify(saved, null, 2));
}

export class Admin {
  readonly node: EmulatedNode;

  constructor(node: EmulatedNode) {
    this.node = node;
  }

  /** The admin node saved by setup.ts, with a live session (else null). */
  static async resume(stand: Stand): Promise<Admin | null> {
    const saved = stand.savedAdmin();
    if (!saved) return null;
    const node = await EmulatedNode.resume(stand, saved);
    const session = await node.sessionRaw();
    if (session.status !== 200 || session.body?.role !== "admin") return null;
    await node.syncOnce(); // bootstrap: learn the epoch before the first push
    return new Admin(node);
  }

  private get stand(): Stand {
    return this.node.stand;
  }

  private authed<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    return this.stand.expect<T>(method, path, { token: this.node.token, body });
  }

  // ----- world seeded by the server on first run -----

  /** Fresh filtered projection of the admin (everything): org, site, people, memberships, ... */
  async states(): Promise<EntityState[]> {
    return (await this.node.bootstrap()).states;
  }

  async seeded(): Promise<{ org_id: string; site_id: string }> {
    const states = await this.states();
    const org = states.find((s) => s.entity === "org" && s.cls === "editable");
    const site = states.find(
      (s) => s.entity === "site" && s.cls === "editable" && s.fields.deleted_at == null,
    );
    if (!org || !site) throw new Error("server did not seed org and site on first run");
    return { org_id: org.entity_id, site_id: site.entity_id };
  }

  /** The membership row of a person on a site (from a fresh bootstrap). */
  async membershipOf(personId: string, siteId?: string): Promise<EntityState | undefined> {
    const states = await this.states();
    return states.find(
      (s) =>
        s.entity === "membership" &&
        s.fields.person_id === personId &&
        (siteId === undefined || s.fields.site_id === siteId) &&
        s.fields.deleted_at == null,
    );
  }

  // ----- people, invites, nodes -----

  async createPerson(name: string, role: SessionRole, siteId?: string): Promise<string> {
    const body: CreatePersonRequest = { name, role };
    if (siteId !== undefined) body.site_id = siteId;
    const r = await this.authed<CreatePersonResponse>("POST", "/api/admin/people", body);
    return r.person_id;
  }

  async createInvite(personId: string, expiresInS?: number): Promise<string> {
    const body: CreateInviteRequest = { person_id: personId };
    if (expiresInS !== undefined) body.expires_in_s = expiresInS;
    const r = await this.authed<CreateInviteResponse>("POST", "/api/admin/invites", body);
    return r.code;
  }

  /** Person + invite + a paired, signed-in and bootstrapped node of the given kind. */
  async pairPerson(
    name: string,
    role: SessionRole,
    siteId: string,
    opts: { kind?: NodeKind; label?: string } = {},
  ): Promise<EmulatedNode> {
    const personId = await this.createPerson(name, role, siteId);
    return this.pairNodeFor(personId, { kind: opts.kind ?? "phone", label: opts.label ?? name });
  }

  /** Another node for an existing person (a second phone), bootstrapped. */
  async pairNodeFor(
    personId: string,
    opts: { kind?: NodeKind; label?: string } = {},
  ): Promise<EmulatedNode> {
    const code = await this.createInvite(personId);
    const node = await EmulatedNode.pair(this.stand, code, opts);
    expect(node.person_id).toBe(personId);
    await node.syncOnce();
    return node;
  }

  async revokeNode(nodeId: string): Promise<void> {
    await this.authed<unknown>("POST", `/api/admin/nodes/${nodeId}/revoke`);
  }

  /** `GET /api/admin/nodes`: every node with the contact report (contracts §10). */
  nodes(): Promise<NodesResponse> {
    return this.authed<NodesResponse>("GET", "/api/admin/nodes");
  }

  /** "Forget device" (contracts §10): the node must wipe and pair again with a fresh identity. */
  forgetNode(nodeId: string): Promise<ForgetNodeResponse> {
    return this.authed<ForgetNodeResponse>("POST", `/api/admin/nodes/${nodeId}/forget`);
  }

  // ----- journal, snapshot, restore (scenarios 4, 5, 8) -----

  journal(): Promise<JournalStatusResponse> {
    return this.authed<JournalStatusResponse>("GET", "/api/admin/journal");
  }

  /** Polls until the background export (every 2 s per contracts §2) reached `seq`. */
  async waitForJournal(seq: number, timeoutMs = 15_000): Promise<JournalStatusResponse> {
    let last: JournalStatusResponse | undefined;
    await expect
      .poll(
        async () => {
          last = await this.journal();
          return last.exported_seq >= seq;
        },
        { timeout: timeoutMs, message: `journal export did not reach seq ${seq}` },
      )
      .toBe(true);
    if (!last) throw new Error("unreachable");
    return last;
  }

  snapshot(): Promise<SnapshotResponse> {
    return this.authed<SnapshotResponse>("POST", "/api/admin/snapshot");
  }

  restore(file: string, journal: boolean): Promise<RestoreResponse> {
    const body: RestoreRequest = { file, journal };
    return this.authed<RestoreResponse>("POST", "/api/admin/restore", body);
  }
}
