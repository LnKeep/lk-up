// `/settings/people/:id` (plan 4.1, 5.5, 5.8): one person — profile, memberships (role per site,
// remove from a site, add to a site), invites for pairing a phone or browser, and "Remove person"
// (soft delete of the person and their memberships). Sync ops for the entity rows, the admin API
// for invites (server-only rows).

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { isPersonRemoved, ROLES, type Role } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  StatusBadge,
} from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { CertificationsSection } from "../../components/Certifications.tsx";
import { type RoleChoice, RoleSelect } from "../../components/RoleSelect.tsx";
import {
  type AdminInvite,
  type AdminNode,
  type AdminNodeKind,
  type AdminPerson,
  type AdminSession,
  type CreatedInvite,
  isOpenInvite,
  type MintedBy,
  useAdminApi,
} from "../../lib/admin.ts";
import { useCustomRoles } from "../../lib/use-custom-roles.ts";
import { useSync } from "../../sync/context.tsx";
import {
  fieldString,
  isRole,
  useLive,
  usePendingKeys,
  useRecord,
  useRole,
} from "../../sync/replica.ts";
import { SsoLinkedNotice } from "../SsoReturnPage.tsx";
import { PersonCapacity } from "./PersonCapacity.tsx";
import { PersonSso } from "./PersonSso.tsx";
import { ResetSecondFactorDialog, useSecondFactorStateLabel } from "./SecondFactorSettings.tsx";
import {
  AdminTable,
  formatDateTime,
  RoleGate,
  SyncStateBadge,
  useAdminErrorText,
  useViewerHint,
} from "./shared.tsx";

const PIN = /^\d{4,6}$/;
/** Roles that may have a password / a PIN (plan 5.5), mirrored from the server. */
const PASSWORD_ROLES: readonly Role[] = ["viewer", "technician", "manager", "admin"];
const PIN_ROLES: readonly Role[] = ["operator", "technician"];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Invite lifetimes offered (seconds); the server's default is 24 h. */
const INVITE_TTLS = [3_600, 86_400, 604_800] as const;

export function PersonPage() {
  return (
    <RoleGate minimum="manager">
      <PersonScreen />
    </RoleGate>
  );
}

function PersonScreen() {
  const { t } = useLingui();
  const { id } = useParams<{ id: string }>();
  const sync = useSync();
  const navigate = useNavigate();
  const person = useRecord("person", id);
  const memberships = useLive("membership").filter((m) => m.fields.person_id === id);
  const sites = useLive("site");
  const pending = usePendingKeys();
  const myRole = useRole();
  const canEdit = myRole === "admin";
  const customRoles = useCustomRoles();
  const api = useAdminApi();
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Contracts §127.7: the person's devices with changes not sent yet, read when the dialog opens. */
  const [unsent, setUnsent] = useState<AdminNode[] | "failed" | null>(null);
  /** Contracts §127.7: what the person made for others and left running, read with the above. */
  const [minted, setMinted] = useState<MintedBy | "failed" | null>(null);
  /** «Revoke these tokens too»: checked unless the administrator unchecks it. */
  const [revokeTokens, setRevokeTokens] = useState(true);
  /** Contracts §127.7: the person's devices include the server's own Mac app (review L6). */
  const [macApp, setMacApp] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const describeError = useAdminErrorText();

  useEffect(() => {
    if (!removing || !id) return;
    let live = true;
    setUnsent(null);
    setMinted(null);
    setRevokeTokens(true);
    setMacApp(false);
    setRemoveError(null);
    api
      .listNodes()
      .then((nodes) => {
        if (!live) return;
        setUnsent(unsentDevices(nodes, id));
        setMacApp(hasMacApp(nodes, id));
      })
      .catch(() => {
        if (live) setUnsent("failed");
      });
    api
      .mintedBy(id)
      .then((list) => {
        if (live) setMinted(list);
      })
      .catch(() => {
        if (live) setMinted("failed");
      });
    return () => {
      live = false;
    };
  }, [removing, id, api]);

  if (!id || !person) {
    return (
      <>
        <PageHeader title={t`Person`} />
        <EmptyState
          title={<Trans>Person not found</Trans>}
          description={<Trans>Nobody with this id is in the local replica.</Trans>}
        />
      </>
    );
  }

  const isSelf = sync.personId === id;
  const removed = isPersonRemoved(person.fields);
  const name = fieldString(person, "name") ?? "";
  const personPending =
    pending.has(`person/${id}`) ||
    memberships.some((m) => pending.has(`membership/${m.entity_id}`));
  let highest: Role | null = null;
  let highestCustom: string | null = null;
  for (const m of memberships) {
    if (
      isRole(m.fields.role) &&
      (highest === null || ROLES.indexOf(m.fields.role) > ROLES.indexOf(highest))
    ) {
      highest = m.fields.role;
      const roleId = m.fields.custom_role_id;
      highestCustom = typeof roleId === "string" ? roleId : null;
    }
  }
  // Contracts §118.10: the header names the custom role of the highest membership, when it has one.
  const customName =
    highestCustom !== null ? (customRoles.byId.get(highestCustom)?.name ?? null) : null;

  async function remove(): Promise<void> {
    setBusy(true);
    setRemoveError(null);
    try {
      // Contracts §127.7: the tokens they made for others, if the box is checked — first, so a
      // failure stops before anything is removed. Each revocation is audited by the route.
      if (minted !== null && minted !== "failed" && revokeTokens) {
        for (const token of minted.api_tokens) {
          try {
            await api.revokeApiToken(token.id);
          } catch (e) {
            setRemoveError(describeError(e));
            return;
          }
        }
      }
      for (const m of memberships) {
        await sync.write({
          entity: "membership",
          entity_id: m.entity_id,
          kind: "delete",
          payload: {},
        });
      }
      await sync.write({ entity: "person", entity_id: id, kind: "delete", payload: {} });
      setRemoving(false);
      navigate("/settings/people");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title={name}
        label={removed ? t`Removed` : isSelf ? t`This is you` : (customName ?? undefined)}
        description={fieldString(person, "email") ?? undefined}
        actions={
          canEdit && !removed && !isSelf ? (
            <Button variant="danger" onClick={() => setRemoving(true)}>
              <Trans>Remove person</Trans>
            </Button>
          ) : undefined
        }
      />
      {/* Contracts §120.12: «Linked.» when the return from the provider's page lands here. */}
      <SsoLinkedNotice />

      <section className="settings__section" aria-labelledby="profile-title">
        <div className="settings__section-head">
          <h2 id="profile-title" className="settings__title">
            <Trans>Profile</Trans>
          </h2>
          <SyncStateBadge pending={pending.has(`person/${id}`)} />
        </div>
        <ProfileForm person={person} disabled={removed || !(canEdit || isSelf)} />
        {/* Contracts §81.1: the hours per week (admins, and managers of the person's sites). */}
        <PersonCapacity person={person} pending={pending.has(`person/${id}`)} disabled={removed} />
      </section>

      {/* Contracts §87: the person's certificates (their sites' managers and admins see them). */}
      <section className="settings__section" aria-labelledby="certs-title">
        <h2 id="certs-title" className="settings__title">
          <Trans>Certificates</Trans>
        </h2>
        <CertificationsSection personId={id} />
      </section>

      {canEdit ? (
        <section className="settings__section" aria-labelledby="account-title">
          <h2 id="account-title" className="settings__title">
            <Trans>Account</Trans>
          </h2>
          <Account
            personId={id}
            personName={name}
            isSelf={isSelf}
            role={highest}
            removed={removed}
            personPending={personPending}
          />
        </section>
      ) : null}

      <section className="settings__section" aria-labelledby="sites-title">
        <h2 id="sites-title" className="settings__title">
          <Trans>Sites and roles</Trans>
        </h2>
        {isSelf ? (
          <p className="ui-muted settings__note">
            <Trans>You cannot change your own role or remove yourself from a site.</Trans>
          </p>
        ) : null}
        <Memberships
          personId={id}
          memberships={memberships}
          sites={sites}
          locked={isSelf || removed || !canEdit}
          pending={pending}
        />
      </section>

      {canEdit ? (
        <>
          <section className="settings__section" aria-labelledby="invites-title">
            <h2 id="invites-title" className="settings__title">
              <Trans>Invites</Trans>
            </h2>
            {removed ? (
              <p className="ui-muted settings__note">
                <Trans>A removed person cannot be invited.</Trans>
              </p>
            ) : (
              <Invites personId={id} personName={name} personPending={personPending} />
            )}
          </section>

          <section className="settings__section" aria-labelledby="devices-title">
            <h2 id="devices-title" className="settings__title">
              <Trans>Devices and sessions</Trans>
            </h2>
            <DevicesAndSessions personId={id} />
          </section>
        </>
      ) : null}

      {removing ? (
        <Dialog
          title={t`Remove ${name}?`}
          closeLabel={t`Cancel`}
          onClose={() => setRemoving(false)}
          busy={busy}
          data-testid="remove-person"
          actions={
            <>
              <Button variant="danger" onClick={() => void remove()} disabled={busy}>
                <Trans>Remove person</Trans>
              </Button>
              <Button onClick={() => setRemoving(false)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              {name} is signed out on all their devices and their API tokens stop for good. Each
              device clears its copy of the plant's data the next time it reaches the server.
            </Trans>
          </p>
          <p>
            <Trans>
              Work orders, comments and history stay as they are. A removed person cannot be added
              back; they stay listed under "Show removed".
            </Trans>
          </p>
          <p>
            <Trans>
              This cannot be undone. Changes on their devices that were not sent yet are lost, even
              if a backup is restored later.
            </Trans>
          </p>
          {macApp ? (
            <p className="settings__note" data-testid="remove-mac-app">
              <Trans>
                This person's devices include the server's own Mac app. After the removal open the
                Mac app and connect it again, or its automatic backups stop.
              </Trans>
            </p>
          ) : null}
          {unsent === "failed" ? (
            <p className="ui-muted" data-testid="remove-unsent-unknown">
              <Trans>Their devices could not be checked for unsent changes.</Trans>
            </p>
          ) : unsent !== null && unsent.length > 0 ? (
            <div className="settings__note" data-testid="remove-unsent">
              <p>
                <Trans>Changes not sent yet from their devices will be lost:</Trans>
              </p>
              <ul>
                {unsent.map((n) => (
                  <li key={n.node_id}>
                    <UnsentLine node={n} />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {minted === "failed" ? (
            <p className="ui-muted" data-testid="remove-minted-unknown">
              <Trans>
                What this person made for others (API tokens, webhooks, contractor links) could not
                be checked.
              </Trans>
            </p>
          ) : minted !== null ? (
            <MintedLists minted={minted} revoke={revokeTokens} onRevoke={setRevokeTokens} />
          ) : null}
          {removeError ? (
            <p className="ui-field__error" role="alert">
              {removeError}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * What the removed person made for others (contracts §127.4, §127.7). The API tokens can be
 * revoked with the removal (checked by default); the webhooks keep sending and the contractor
 * links stay valid, so the administrator is told where to look.
 */
function MintedLists({
  minted,
  revoke,
  onRevoke,
}: {
  minted: MintedBy;
  revoke: boolean;
  onRevoke: (on: boolean) => void;
}) {
  const boxId = useId();
  return (
    <>
      {minted.api_tokens.length > 0 ? (
        <div className="settings__note" data-testid="remove-minted-tokens">
          <p>
            <Trans>API tokens this person created ({minted.api_tokens.length})</Trans>
          </p>
          <ul>
            {minted.api_tokens.map((token) => (
              <li key={token.id}>{token.name}</li>
            ))}
          </ul>
          <label htmlFor={boxId}>
            <input
              id={boxId}
              type="checkbox"
              checked={revoke}
              onChange={(e) => onRevoke(e.target.checked)}
            />{" "}
            <Trans>Revoke these tokens too</Trans>
          </label>
        </div>
      ) : null}
      {minted.webhooks.length > 0 ? (
        <div className="settings__note" data-testid="remove-minted-webhooks">
          <p>
            <Trans>
              Webhooks this person set up ({minted.webhooks.length}) keep sending — review them:{" "}
              <Link to="/settings/webhooks">Settings → Webhooks</Link>
            </Trans>
          </p>
          <ul>
            {minted.webhooks.map((hook) => (
              <li key={hook.id}>{hook.name}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {minted.contractor_links > 0 ? (
        <p className="settings__note" data-testid="remove-minted-links">
          <Trans>
            Contractor links this person issued ({minted.contractor_links}) stay valid until they
            expire.
          </Trans>
        </p>
      ) : null}
      {minted.invites_for_others > 0 ? (
        <p className="settings__note" data-testid="remove-minted-invites">
          <Plural
            value={minted.invites_for_others}
            one="# unused invite this person made for others stops working."
            other="# unused invites this person made for others stop working."
          />
        </p>
      ) : null}
    </>
  );
}

/**
 * The person's devices that still hold changes the server has not seen (contracts §127.7): from
 * `GET /api/admin/nodes`, not forgotten, no station (a station's queue is the people's who sign in
 * there) and no API token. A revoked device stays on the list: the removal is answered first
 * (§127.4), so the device discards its changes as well. Removing the person discards those changes.
 */
export function unsentDevices(nodes: readonly AdminNode[], personId: string): AdminNode[] {
  return nodes.filter(
    (n) =>
      n.person_id === personId &&
      (n.last_unsynced ?? 0) > 0 &&
      n.forgotten_at === null &&
      n.station_site_id === undefined &&
      n.kind !== "station" &&
      n.kind !== "api_token",
  );
}

/**
 * Whether the person's devices include the server's own Mac app (contracts §127.7, review L6):
 * the app pairs with the admin's session as kind `station` — no other client pairs with that kind
 * (a tablet becomes a station through its own row, `station_site_id`, and keeps the kind it paired
 * with) — and its hourly backup request is signed in as that person. Not revoked, not forgotten.
 */
export function hasMacApp(nodes: readonly AdminNode[], personId: string): boolean {
  return nodes.some(
    (n) =>
      n.person_id === personId &&
      n.kind === "station" &&
      n.revoked_at === null &&
      n.forgotten_at === null,
  );
}

function useNodeKindLabels(): Record<AdminNodeKind, string> {
  const { t } = useLingui();
  return {
    phone: t`Phone`,
    browser: t`Browser`,
    station: t`Station`,
    server: t`Server`,
    cloud: t`Cloud`,
    signer: t`Contractor links`,
    // Contracts §115.1: the node of an API token; revoked on Settings → API only.
    api_token: t`API token`,
  };
}

/**
 * «Ann's phone — up to 2 changes, last seen Oct 4, 2026, 9:00 AM.» The count is the device's whole
 * queue, other people's sealed changes included (`X-Lkup-Unsynced`): only the removed person's go.
 */
function UnsentLine({ node }: { node: AdminNode }) {
  const { i18n } = useLingui();
  const kindLabels = useNodeKindLabels();
  const label = node.label ?? kindLabels[node.kind];
  const count = node.last_unsynced ?? 0;
  const seen = formatDateTime(node.last_seen_at, i18n.locale);
  return (
    <Plural
      value={count}
      one={`${label} — up to # change, last seen ${seen}.`}
      other={`${label} — up to # changes, last seen ${seen}.`}
    />
  );
}

function ProfileForm({ person, disabled }: { person: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const myRole = useRole();
  const ids = { name: useId(), email: useId(), locale: useId(), rate: useId() };
  const rateValue = person.fields.hourly_rate;
  const current = {
    name: fieldString(person, "name") ?? "",
    email: fieldString(person, "email") ?? "",
    locale: fieldString(person, "locale") ?? "",
    rate: typeof rateValue === "number" ? String(rateValue) : "",
  };
  const [name, setName] = useState(current.name);
  const [email, setEmail] = useState(current.email);
  const [locale, setLocale] = useState(current.locale);
  const [rate, setRate] = useState(current.rate);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const patch: Record<string, unknown> = {};
  if (name.trim() !== current.name) patch.name = name.trim();
  if (email.trim() !== current.email) patch.email = email.trim() === "" ? null : email.trim();
  if (locale.trim() !== current.locale) patch.locale = locale.trim() === "" ? null : locale.trim();
  if (rate.trim() !== current.rate) patch.hourly_rate = rate.trim() === "" ? null : Number(rate);
  const changed = Object.keys(patch).length > 0;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (name.trim() === "") return setError(t`The name cannot be empty.`);
    if (typeof patch.email === "string" && !EMAIL.test(patch.email)) {
      return setError(t`The email address does not look right.`);
    }
    if (typeof patch.locale === "string" && patch.locale.length < 2) {
      return setError(t`The locale is a BCP 47 tag, e.g. en-US.`);
    }
    if ("hourly_rate" in patch && patch.hourly_rate !== null) {
      const n = patch.hourly_rate as number;
      if (!Number.isFinite(n) || n < 0) return setError(t`The hourly rate is a number, 0 or more.`);
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "person",
        entity_id: person.entity_id,
        kind: "update",
        payload: patch,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="settings__form" onSubmit={onSubmit} noValidate aria-label={t`Profile`}>
      <Field label={t`Name`} htmlFor={ids.name}>
        <Input
          id={ids.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={200}
          disabled={disabled}
        />
      </Field>
      <Field label={t`Email`} htmlFor={ids.email} optional={t`optional`}>
        <Input
          id={ids.email}
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          disabled={disabled}
        />
      </Field>
      <Field
        label={t`Locale`}
        htmlFor={ids.locale}
        optional={t`optional`}
        hint={t`BCP 47 tag, e.g. en-US or es-MX.`}
      >
        <Input
          id={ids.locale}
          value={locale}
          onChange={(e) => setLocale(e.target.value)}
          maxLength={16}
          disabled={disabled}
        />
      </Field>
      <Field
        label={t`Hourly rate`}
        htmlFor={ids.rate}
        optional={t`optional`}
        hint={t`In the organization's currency; used for labour costs.`}
      >
        <Input
          id={ids.rate}
          className="ui-mono"
          inputMode="decimal"
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          maxLength={12}
          disabled={disabled || myRole !== "admin"}
        />
      </Field>
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy || !changed || disabled}>
          <Trans>Save</Trans>
        </Button>
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}

function Memberships({
  personId,
  memberships,
  sites,
  locked,
  pending,
}: {
  personId: string;
  memberships: EditableState[];
  sites: EditableState[];
  locked: boolean;
  pending: ReadonlySet<string>;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const viewerHint = useViewerHint();
  const siteName = new Map(sites.map((s) => [s.entity_id, fieldString(s, "name") ?? s.entity_id]));
  const free = sites.filter((s) => !memberships.some((m) => m.fields.site_id === s.entity_id));
  const [addSite, setAddSite] = useState("");
  const [addChoice, setAddChoice] = useState<RoleChoice>({
    role: "technician",
    customRoleId: null,
  });
  const addRole = addChoice.role;
  const [error, setError] = useState<string | null>(null);
  const siteId = useId();
  const roleId = useId();
  const chosenSite = free.some((s) => s.entity_id === addSite)
    ? addSite
    : (free[0]?.entity_id ?? "");

  async function guarded(action: () => Promise<unknown>): Promise<void> {
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const rows = [...memberships].sort((a, b) =>
    (siteName.get(String(a.fields.site_id)) ?? "").localeCompare(
      siteName.get(String(b.fields.site_id)) ?? "",
    ),
  );

  return (
    <>
      <AdminTable
        caption={t`Sites and roles`}
        empty={t`Not on any site: this person cannot sign in to anything yet.`}
        rows={rows}
        rowKey={(m) => m.entity_id}
        columns={[
          {
            key: "site",
            header: t`Site`,
            render: (m) => siteName.get(String(m.fields.site_id)) ?? "?",
          },
          {
            key: "role",
            header: t`Role`,
            render: (m) => (
              // Contracts §118.10: the built-in roles with their custom roles under them; one
              // membership op `{ role, custom_role_id }` (null for a built-in role).
              <RoleSelect
                ariaLabel={t`Role on ${siteName.get(String(m.fields.site_id)) ?? "?"}`}
                value={{
                  role: isRole(m.fields.role) ? m.fields.role : "operator",
                  customRoleId:
                    typeof m.fields.custom_role_id === "string" ? m.fields.custom_role_id : null,
                }}
                disabled={locked}
                onChange={(choice) =>
                  void guarded(() =>
                    sync.write({
                      entity: "membership",
                      entity_id: m.entity_id,
                      kind: "update",
                      payload: { role: choice.role, custom_role_id: choice.customRoleId },
                    }),
                  )
                }
              />
            ),
          },
          {
            key: "state",
            header: t`State`,
            render: (m) => <SyncStateBadge pending={pending.has(`membership/${m.entity_id}`)} />,
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            align: "end",
            render: (m) => (
              <Button
                size="sm"
                variant="danger"
                disabled={locked}
                onClick={() =>
                  void guarded(() =>
                    sync.write({
                      entity: "membership",
                      entity_id: m.entity_id,
                      kind: "delete",
                      payload: {},
                    }),
                  )
                }
              >
                <Trans>Remove from site</Trans>
              </Button>
            ),
          },
        ]}
      />
      {!locked && free.length > 0 ? (
        <form
          className="settings__inline"
          aria-label={t`Add to site`}
          onSubmit={(e) => {
            e.preventDefault();
            if (!chosenSite) return;
            void guarded(() =>
              sync.write({
                entity: "membership",
                kind: "create",
                payload: {
                  person_id: personId,
                  site_id: chosenSite,
                  role: addRole,
                  ...(addChoice.customRoleId ? { custom_role_id: addChoice.customRoleId } : {}),
                },
              }),
            );
          }}
        >
          <Field label={t`Site`} htmlFor={siteId}>
            <Select id={siteId} value={chosenSite} onChange={(e) => setAddSite(e.target.value)}>
              {free.map((s) => (
                <option key={s.entity_id} value={s.entity_id}>
                  {fieldString(s, "name")}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label={t`Role`}
            htmlFor={roleId}
            hint={addRole === "viewer" ? viewerHint : undefined}
          >
            <RoleSelect id={roleId} value={addChoice} onChange={setAddChoice} />
          </Field>
          <div className="settings__form-actions">
            <Button type="submit">
              <Trans>Add to site</Trans>
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

function Invites({
  personId,
  personName,
  personPending,
}: {
  personId: string;
  personName: string;
  personPending: boolean;
}) {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const [invites, setInvites] = useState<AdminInvite[] | null>(null);
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const [ttl, setTtl] = useState<number>(86_400);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ttlId = useId();
  const codeRef = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.listInvites(personId);
      const now = Date.now();
      setInvites(list.filter((i) => isOpenInvite(i, now)));
    } catch (e) {
      setError(describe(e));
    }
  }, [api, personId, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      setCreated(await api.createInvite(personId, ttl));
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.deleteInvite(id);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function copy(): Promise<void> {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.code);
      setCopied(true);
    } catch {
      // No clipboard (insecure context, old WebView): select the code so a long press copies it.
      const node = codeRef.current;
      const selection = window.getSelection?.();
      if (node && selection) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }

  const ttlLabels: Record<number, string> = {
    3600: t`1 hour`,
    86400: t`24 hours`,
    604800: t`7 days`,
  };

  return (
    <>
      <p className="settings__note">
        <Trans>
          {personName} enters the code on their phone or in a browser under Sign in. A code pairs
          one device, works once and only until it expires.
        </Trans>
      </p>
      <form className="settings__inline" onSubmit={create} aria-label={t`Create invite`}>
        <Field label={t`Valid for`} htmlFor={ttlId}>
          <Select id={ttlId} value={String(ttl)} onChange={(e) => setTtl(Number(e.target.value))}>
            {INVITE_TTLS.map((s) => (
              <option key={s} value={s}>
                {ttlLabels[s]}
              </option>
            ))}
          </Select>
        </Field>
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy || personPending}>
            <Trans>Create invite</Trans>
          </Button>
          {personPending ? (
            <span className="ui-muted">
              <Trans>Waiting for the sync: the server does not know this person yet.</Trans>
            </span>
          ) : null}
        </div>
      </form>
      {created ? (
        <div className="invite-code" data-testid="invite-code-panel">
          <span className="ui-label invite-code__label">
            <Trans>Invite code</Trans>
          </span>
          <code ref={codeRef} className="invite-code__value" data-testid="invite-code">
            {created.code}
          </code>
          <div className="invite-code__actions">
            <Button size="sm" onClick={() => void copy()}>
              {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
            </Button>
            <span className="ui-muted">
              <Trans>Expires {formatDateTime(created.expires_at, i18n.locale)}</Trans>
            </span>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <h3 className="settings__subtitle">
        {invites === null ? (
          <Trans>Open invites</Trans>
        ) : (
          <Plural
            value={invites.length}
            _0="No open invites"
            one="# open invite"
            other="# open invites"
          />
        )}
      </h3>
      <AdminTable
        caption={t`Open invites`}
        empty={invites === null ? t`Loading…` : t`No open invites. Create one to pair a device.`}
        rows={invites ?? []}
        rowKey={(i) => i.id}
        columns={[
          {
            key: "created",
            header: t`Created`,
            mono: true,
            render: (i) => formatDateTime(i.created_at, i18n.locale),
          },
          {
            key: "expires",
            header: t`Expires`,
            mono: true,
            render: (i) => formatDateTime(i.expires_at, i18n.locale),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            align: "end",
            render: (i) => (
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void revoke(i.id)}>
                <Trans>Revoke</Trans>
              </Button>
            ),
          },
        ]}
      />
    </>
  );
}

/**
 * Password and PIN (plan 5.5): the flags come from `GET /api/admin/people` (never the hashes).
 * An admin sets or resets anyone's password (technician and up) and PIN (operator, technician);
 * for their own password the current one is asked, like everywhere else.
 */
function Account({
  personId,
  personName,
  isSelf,
  role,
  removed,
  personPending,
}: {
  personId: string;
  personName: string;
  isSelf: boolean;
  role: Role | null;
  removed: boolean;
  personPending: boolean;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const [flags, setFlags] = useState<Pick<
    AdminPerson,
    "has_password" | "has_pin" | "second_factor"
  > | null>(null);
  const [dialog, setDialog] = useState<"password" | "pin" | null>(null);
  /** Contracts §121.12: the confirm of «Reset» for the person's two-step sign-in. */
  const [resettingFactor, setResettingFactor] = useState(false);
  const factorLabel = useSecondFactorStateLabel();
  const [current, setCurrent] = useState("");
  const [value, setValue] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = { current: useId(), value: useId(), confirm: useId() };

  const load = useCallback(async () => {
    try {
      const me = (await api.listPeople()).find((p) => p.person_id === personId);
      setFlags(
        me
          ? {
              has_password: me.has_password,
              has_pin: me.has_pin,
              second_factor: me.second_factor ?? "off",
            }
          : { has_password: false, has_pin: false, second_factor: "off" },
      );
    } catch (e) {
      setError(describe(e));
    }
  }, [api, personId, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  const passwordAllowed = role !== null && PASSWORD_ROLES.includes(role);
  const pinAllowed = role !== null && PIN_ROLES.includes(role);

  function open(kind: "password" | "pin"): void {
    setDialog(kind);
    setCurrent("");
    setValue("");
    setConfirm("");
    setError(null);
  }

  async function guarded(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      setDialog(null);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (dialog === "password") {
      if (value.length < 8) return setError(t`The password needs at least 8 characters.`);
      if (value !== confirm) return setError(t`The two passwords differ.`);
      if (isSelf && flags?.has_password && current === "") {
        return setError(t`Enter your current password to change it.`);
      }
      await guarded(() =>
        isSelf ? api.setOwnPassword(value, current) : api.setPersonPassword(personId, value),
      );
    } else if (dialog === "pin") {
      if (!PIN.test(value)) return setError(t`A PIN is 4 to 6 digits.`);
      if (value !== confirm) return setError(t`The two PINs differ.`);
      await guarded(() => api.setPersonPin(personId, value));
    }
  }

  return (
    <>
      <dl className="account" data-testid="account">
        <dt className="account__term">
          <Trans>Password</Trans>
        </dt>
        <dd className="account__row">
          {flags === null ? (
            <span className="ui-muted">—</span>
          ) : flags.has_password ? (
            <StatusBadge tone="run">{t`Set`}</StatusBadge>
          ) : (
            <StatusBadge tone="neutral">{t`Not set`}</StatusBadge>
          )}
          {!removed && passwordAllowed ? (
            <span className="settings__row-actions">
              <Button size="sm" onClick={() => open("password")} disabled={busy || personPending}>
                {flags?.has_password ? <Trans>Change password</Trans> : <Trans>Set password</Trans>}
              </Button>
              {flags?.has_password && !isSelf ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => void guarded(() => api.clearPersonPassword(personId))}
                >
                  <Trans>Reset</Trans>
                </Button>
              ) : null}
            </span>
          ) : (
            <span className="ui-muted">
              <Trans>Passwords are for technicians, managers and admins.</Trans>
            </span>
          )}
        </dd>
        {passwordAllowed ? (
          <>
            <dt className="account__term">
              <Trans>Two-step sign-in</Trans>
            </dt>
            <dd className="account__row" data-testid="person-second-factor">
              {flags === null ? (
                <span className="ui-muted">—</span>
              ) : (
                <StatusBadge
                  tone={
                    flags.second_factor === "on"
                      ? "run"
                      : flags.second_factor === "locked" || flags.second_factor === "unreadable"
                        ? "stop"
                        : "neutral"
                  }
                >
                  {factorLabel(flags.second_factor)}
                </StatusBadge>
              )}
              {!removed && !isSelf && flags !== null && flags.second_factor !== "off" ? (
                <span className="settings__row-actions">
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="person-second-factor-reset"
                    disabled={busy}
                    onClick={() => setResettingFactor(true)}
                  >
                    <Trans>Reset</Trans>
                  </Button>
                </span>
              ) : null}
            </dd>
          </>
        ) : null}
        <dt className="account__term">
          <Trans>PIN</Trans>
        </dt>
        <dd className="account__row">
          {flags === null ? (
            <span className="ui-muted">—</span>
          ) : flags.has_pin ? (
            <StatusBadge tone="run">{t`Set`}</StatusBadge>
          ) : (
            <StatusBadge tone="neutral">{t`Not set`}</StatusBadge>
          )}
          {!removed && pinAllowed ? (
            <span className="settings__row-actions">
              <Button size="sm" onClick={() => open("pin")} disabled={busy || personPending}>
                {flags?.has_pin ? <Trans>Change PIN</Trans> : <Trans>Set PIN</Trans>}
              </Button>
              {flags?.has_pin ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => void guarded(() => api.clearPersonPin(personId))}
                >
                  <Trans>Clear PIN</Trans>
                </Button>
              ) : null}
            </span>
          ) : (
            <span className="ui-muted">
              <Trans>PINs are for operators and technicians (stations, phase 3).</Trans>
            </span>
          )}
        </dd>
        {/* Contracts §120.13: the link to the single sign-on provider, when there is one. */}
        <PersonSso
          personId={personId}
          personName={personName}
          isSelf={isSelf}
          role={role}
          hasPassword={flags === null ? null : flags.has_password}
          removed={removed}
        />
      </dl>
      {error && dialog === null ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      {resettingFactor ? (
        <ResetSecondFactorDialog
          name={personName}
          onClose={() => setResettingFactor(false)}
          onSubmit={async (body) => {
            await api.resetSecondFactor(personId, body);
            setResettingFactor(false);
            await load();
          }}
        />
      ) : null}
      {dialog ? (
        <Dialog
          title={
            dialog === "password"
              ? isSelf
                ? t`Change your password`
                : t`Set a password for ${personName}`
              : t`Set a PIN for ${personName}`
          }
          closeLabel={t`Cancel`}
          onClose={() => setDialog(null)}
          busy={busy}
          data-testid={`${dialog}-dialog`}
          actions={
            <>
              <Button variant="primary" type="submit" form="account-form" disabled={busy}>
                <Trans>Save</Trans>
              </Button>
              <Button onClick={() => setDialog(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form id="account-form" className="settings__form" onSubmit={submit} noValidate>
            {dialog === "password" && isSelf && flags?.has_password ? (
              <Field label={t`Current password`} htmlFor={ids.current}>
                <Input
                  id={ids.current}
                  type="password"
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                  autoComplete="current-password"
                />
              </Field>
            ) : null}
            <Field
              label={dialog === "password" ? t`New password` : t`PIN`}
              htmlFor={ids.value}
              hint={dialog === "password" ? t`At least 8 characters.` : t`4 to 6 digits.`}
            >
              <Input
                id={ids.value}
                type="password"
                inputMode={dialog === "pin" ? "numeric" : undefined}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Field
              label={dialog === "password" ? t`Repeat the password` : t`Repeat the PIN`}
              htmlFor={ids.confirm}
            >
              <Input
                id={ids.confirm}
                type="password"
                inputMode={dialog === "pin" ? "numeric" : undefined}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            {!isSelf && dialog === "password" ? (
              <p className="ui-muted">
                <Trans>Tell {personName} the password in person; it is never sent anywhere.</Trans>
              </p>
            ) : null}
            {error ? (
              <p className="ui-field__error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        </Dialog>
      ) : null}
    </>
  );
}

/** The person's nodes (contracts §10) and live sessions (plan 5.5), each revocable. */
function DevicesAndSessions({ personId }: { personId: string }) {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const sync = useSync();
  const navigate = useNavigate();
  const [nodes, setNodes] = useState<AdminNode[] | null>(null);
  const [sessions, setSessions] = useState<AdminSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ownNode = sync.node?.node_id ?? null;

  const load = useCallback(async () => {
    setError(null);
    try {
      const [n, s] = await Promise.all([api.listNodes(), api.listSessions(personId)]);
      setNodes(n.filter((x) => x.person_id === personId));
      setSessions(s);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, personId, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  const kindLabels = useNodeKindLabels();

  async function guarded(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function revokeSession(s: AdminSession): Promise<void> {
    await guarded(() => api.revokeSession(s.id));
    if (s.current) {
      // This browser's own session is gone: the next request is 401 and the gate shows sign-in.
      await sync.checkConnection().catch(() => undefined);
      navigate("/sign-in", { replace: true });
    }
  }

  return (
    <>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <h3 className="settings__subtitle">
        <Trans>Devices</Trans>
      </h3>
      <AdminTable
        caption={t`Devices of this person`}
        empty={nodes === null && !error ? t`Loading…` : t`No devices yet.`}
        rows={nodes ?? []}
        rowKey={(n) => n.node_id}
        columns={[
          {
            key: "device",
            header: t`Device`,
            render: (n) => (
              <span className="settings__badges">
                {n.label ?? kindLabels[n.kind]}
                {n.node_id === ownNode ? (
                  <StatusBadge tone="run">{t`This device`}</StatusBadge>
                ) : null}
              </span>
            ),
          },
          { key: "kind", header: t`Kind`, render: (n) => kindLabels[n.kind] ?? n.kind },
          {
            key: "seen",
            header: t`Last contact`,
            mono: true,
            render: (n) => formatDateTime(n.last_seen_at, i18n.locale),
          },
          {
            key: "state",
            header: t`State`,
            render: (n) =>
              n.forgotten_at !== null ? (
                <StatusBadge tone="stop">{t`Forgotten`}</StatusBadge>
              ) : n.revoked_at !== null ? (
                <StatusBadge tone="warn">{t`Revoked`}</StatusBadge>
              ) : (
                <StatusBadge tone="run">{t`Active`}</StatusBadge>
              ),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            align: "end",
            render: (n) =>
              // Contracts §115.1: an API token's node is revoked on Settings → API.
              n.revoked_at === null && n.node_id !== ownNode && n.kind !== "api_token" ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void guarded(() => api.revokeNode(n.node_id))}
                >
                  <Trans>Revoke</Trans>
                </Button>
              ) : null,
          },
        ]}
      />
      <h3 className="settings__subtitle">
        <Trans>Sessions</Trans>
      </h3>
      <AdminTable
        caption={t`Sessions of this person`}
        empty={sessions === null && !error ? t`Loading…` : t`No live sessions.`}
        rows={sessions ?? []}
        rowKey={(s) => s.id}
        columns={[
          {
            key: "device",
            header: t`Device`,
            render: (s) => (
              <span className="settings__badges">
                {s.label ?? kindLabels[s.kind]}
                {s.current ? <StatusBadge tone="run">{t`This session`}</StatusBadge> : null}
              </span>
            ),
          },
          {
            key: "created",
            header: t`Signed in`,
            mono: true,
            render: (s) => formatDateTime(s.created_at, i18n.locale),
          },
          {
            key: "seen",
            header: t`Last seen`,
            mono: true,
            render: (s) => formatDateTime(s.last_seen_at, i18n.locale),
          },
          {
            key: "expires",
            header: t`Expires`,
            mono: true,
            render: (s) => formatDateTime(s.expires_at, i18n.locale),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            align: "end",
            render: (s) => (
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => void revokeSession(s)}
              >
                <Trans>Revoke</Trans>
              </Button>
            ),
          },
        ]}
      />
    </>
  );
}
