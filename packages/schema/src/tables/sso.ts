// Contracts §120: single sign-on through OpenID Connect. Three server-only tables, never synced, never
// read through an API as rows; carried by the snapshot like `person_secret`. The client secret is
// stored in plain like the other secrets the server uses in plain (webhook secrets, the SMTP
// password, the signer key — decision 7); what is only compared is hashed (the flow's state and ticket).

import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { site } from "./core.ts";
import { person } from "./people.ts";

/** Contracts §120.3: the protocol of a provider. One kind today; a text column, so another needs no migration. */
export const SSO_PROVIDER_KINDS = ["oidc"] as const;
export type SsoProviderKind = (typeof SSO_PROVIDER_KINDS)[number];

/** Contracts §120.7: how an identity was tied to a person — by the matching e-mail, by the person, or created by the sign-in. */
export const SSO_LINKED_BY = ["email", "self", "created"] as const;
export type SsoLinkedBy = (typeof SSO_LINKED_BY)[number];

/** Contracts §120.2: what a flow is for — a sign-in, or a signed-in person linking an identity. */
export const SSO_FLOW_PURPOSES = ["sign_in", "link"] as const;
export type SsoFlowPurpose = (typeof SSO_FLOW_PURPOSES)[number];

/** Contracts §120.2: where the flow was started — the web client or the app (a one-time ticket instead of cookies). */
export const SSO_FLOW_CLIENTS = ["web", "app"] as const;
export type SsoFlowClient = (typeof SSO_FLOW_CLIENTS)[number];

/** Contracts §120.5: where a flow stands. */
export const SSO_FLOW_STATUSES = ["started", "returned", "done", "failed"] as const;
export type SsoFlowStatus = (typeof SSO_FLOW_STATUSES)[number];

/**
 * Contracts §120.3: an identity provider the administrators set up. The discovery document and the
 * signing keys are cached as JSON with the time they were fetched; `ca_pem` is a private CA bundle
 * for an IdP on the LAN (120.3). `allowed_domains` limits the e-mail domains accepted, `link_by_email`
 * and `auto_create` say how an unknown identity is tied to a person (a created person lands on
 * `auto_create_site_id`), `session_days` caps the session of this provider's sign-in (the session's
 * hard expiry), `required` turns the password sign-in off for people of this provider.
 */
export const sso_provider = sqliteTable("sso_provider", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: SSO_PROVIDER_KINDS }).notNull(),
  name: text("name").notNull(),
  issuer: text("issuer").notNull(),
  client_id: text("client_id").notNull(),
  client_secret: text("client_secret").notNull(),
  ca_pem: text("ca_pem"),
  redirect_base: text("redirect_base").notNull(),
  prompt: text("prompt"),
  allowed_domains: text("allowed_domains", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  link_by_email: integer("link_by_email", { mode: "boolean" }).notNull().default(true),
  auto_create: integer("auto_create", { mode: "boolean" }).notNull().default(false),
  auto_create_site_id: text("auto_create_site_id").references(() => site.id),
  session_days: integer("session_days"),
  app_enabled: integer("app_enabled", { mode: "boolean" }).notNull().default(false),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  required: integer("required", { mode: "boolean" }).notNull().default(false),
  discovery: text("discovery", { mode: "json" }).$type<Record<string, unknown>>(),
  discovered_at: integer("discovered_at"),
  jwks: text("jwks", { mode: "json" }).$type<Record<string, unknown>>(),
  jwks_fetched_at: integer("jwks_fetched_at"),
  last_test_at: integer("last_test_at"),
  last_test_error: text("last_test_error"),
  created_by: text("created_by").notNull(),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
});

/**
 * Contracts §120.7: a person's identity at a provider. The key is (issuer, subject) — the `sub`
 * claim, never the e-mail; one identity per person and provider. `issuer` is copied from the
 * provider so a changed provider URL cannot silently re-point an identity.
 */
export const sso_identity = sqliteTable(
  "sso_identity",
  {
    id: text("id").primaryKey(),
    provider_id: text("provider_id")
      .notNull()
      .references(() => sso_provider.id),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    email: text("email"),
    name: text("name"),
    linked_by: text("linked_by", { enum: SSO_LINKED_BY }).notNull(),
    linked_at: integer("linked_at").notNull(),
    last_sign_in_at: integer("last_sign_in_at"),
  },
  (t) => [
    uniqueIndex("sso_identity_sub_uq").on(t.issuer, t.subject),
    uniqueIndex("sso_identity_person_uq").on(t.provider_id, t.person_id),
  ],
);

/**
 * Contracts §120.2, §120.5: one authorization round trip. `state_hash` is sha256 of the `state` sent to the
 * IdP (the value itself is never stored), `nonce` and `code_verifier` (PKCE) wait here for the
 * callback, `tab_binding` ties the callback to the browser tab that started it. The node fields
 * hold what the sign-in will register (as in the half session of §121.5); for the app, `ticket_hash`
 * and `ticket_expires_at` are the one-time ticket handed back instead of a cookie.
 */
export const sso_flow = sqliteTable(
  "sso_flow",
  {
    id: text("id").primaryKey(),
    provider_id: text("provider_id")
      .notNull()
      .references(() => sso_provider.id),
    issuer: text("issuer").notNull(),
    purpose: text("purpose", { enum: SSO_FLOW_PURPOSES }).notNull(),
    client: text("client", { enum: SSO_FLOW_CLIENTS }).notNull(),
    redirect_uri: text("redirect_uri").notNull(),
    state_hash: text("state_hash").notNull(),
    nonce: text("nonce").notNull(),
    code_verifier: text("code_verifier"),
    tab_binding: text("tab_binding").notNull(),
    node_id: text("node_id"),
    node_public_key: text("node_public_key"),
    node_kind: text("node_kind"),
    node_label: text("node_label"),
    person_id: text("person_id"),
    status: text("status", { enum: SSO_FLOW_STATUSES }).notNull(),
    error: text("error"),
    linked_by: text("linked_by"),
    ticket_hash: text("ticket_hash"),
    ticket_expires_at: integer("ticket_expires_at"),
    ip: text("ip"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("sso_flow_state_uq").on(t.state_hash),
    index("sso_flow_created_idx").on(t.created_at),
  ],
);
