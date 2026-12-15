// What a person made for others and left running (contracts §127.4, §127.7): the credentials and
// links that do not end with them. Removing a person ends what they hold (`PersonRemoval`); an
// administrator who is removed still made API tokens for integration users, webhooks to their ERP
// and links for contractors, and those keep working. The Remove person dialog asks for this list
// (`GET /api/admin/people/:id/minted`) so the administrator can review it: the tokens they may
// revoke at once, the webhooks and links they are told about.
//
// Active API tokens created by the person for somebody else (their own end with them), active
// webhooks they set up, live contractor links they issued. Names and ids only — never a secret.
// Also a count of the unused, unexpired invites they made for other people: those do end with the
// person (`PersonRemoval`, and `pair` refuses them), so the dialog says they stop (review2 N3).

import { allTokens } from "./api-tokens.ts";
import type { SyncRuntime } from "./runtime.ts";

export interface MintedBy {
  api_tokens: Array<{ id: string; name: string }>;
  webhooks: Array<{ id: string; name: string }>;
  contractor_links: number;
  /** Unused, unexpired invites the person made for other people: they stop working with the removal. */
  invites_for_others: number;
}

export function mintedBy(runtime: SyncRuntime, personId: string): MintedBy {
  const db = runtime.db;
  const tokens = allTokens(db)
    .filter(
      (t) =>
        t.created_by === personId &&
        t.person_id !== personId &&
        t.revoked_at === null &&
        runtime.apiTokens.state(t) !== "expired",
    )
    .map((t) => ({ id: t.node_id, name: t.name }));
  const webhooks = db.all<{ id: string; name: string }>(
    "SELECT id, name FROM webhook WHERE created_by = $p AND active = 1 ORDER BY created_at, id",
    { p: personId },
  );
  const links = db
    .all<Parameters<SyncRuntime["contractorLinks"]["state"]>[0]>(
      "SELECT * FROM contractor_link WHERE created_by = $p AND revoked_at IS NULL",
      { p: personId },
    )
    .filter((l) => runtime.contractorLinks.state(l) === "live").length;
  const invites =
    db.get<{ n: number }>(
      "SELECT count(*) AS n FROM invite WHERE created_by = $p AND person_id != $p AND used_at IS NULL AND expires_at > $now",
      { p: personId, now: runtime.now() },
    )?.n ?? 0;
  return { api_tokens: tokens, webhooks, contractor_links: links, invites_for_others: invites };
}
