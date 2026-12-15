// `/settings/roles/new` and `/settings/roles/:id` (contracts §118.9), administrators: one custom role —
// its name, its base role (read-only once saved: to change it, make a new role), a description, and the
// things the role may do, by group, as checkboxes: ticked = allowed, and what is unticked is what the
// role has taken away (stored as the unticked keys). Only the switches that apply to the base are
// listed; a switch whose module is off says so. No purchase order writing takes the PO approval with it:
// the implied box unticks and disables. «See costs» is not offered in this wave (review M3): no box,
// no Money paragraph; a role that stores it keeps it and it takes nothing away. Save is one
// `custom_role` create or update. Remove role: refused, naming the people, while someone holds it.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  CUSTOM_ROLE_BASES,
  CUSTOM_ROLE_DESCRIPTION_MAX,
  CUSTOM_ROLE_NAME_MAX,
  closedSwitches,
  OFFERED_SWITCHES,
  type RoleSwitch,
  SWITCH_GROUP,
  SWITCH_GROUPS,
  SWITCH_MODULE,
  type SwitchGroup,
  switchApplies,
} from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useModuleWords } from "../../lib/module-words.ts";
import { useModules } from "../../lib/modules.ts";
import { useSwitchLabels } from "../../lib/role-switch-labels.tsx";
import {
  type CustomRoleRow,
  type RoleNameProblem,
  roleNameProblem,
  useCustomRoles,
  useRoleHolders,
} from "../../lib/use-custom-roles.ts";
import { usePersonNames, useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { AdminGate, useRoleLabels } from "./shared.tsx";

export function RolePage() {
  return (
    <AdminGate>
      <RoleScreen />
    </AdminGate>
  );
}

function RoleScreen() {
  const { t } = useLingui();
  const { id } = useParams();
  const roles = useCustomRoles();
  const [reloads, setReloads] = useState(0);
  const existing = id ? roles.byId.get(id) : undefined;
  if (id && (!existing || existing.deleted)) {
    return (
      <>
        <PageHeader title={t`Role not found`} />
        <EmptyState
          title={<Trans>This role does not exist</Trans>}
          description={<Trans>It may have been removed. Pick one from the list.</Trans>}
          action={
            <Link to="/settings/roles" className="ui-btn ui-btn--secondary">
              {t`Back to roles`}
            </Link>
          }
        />
      </>
    );
  }
  return (
    <RoleForm
      key={`${existing?.id ?? "new"}:${reloads}`}
      existing={existing ?? null}
      roles={roles.all}
      onReload={() => setReloads((n) => n + 1)}
    />
  );
}

/** How long Save waits for the authority's answer to a change of switches before it lets go (offline). */
const ANSWER_WAIT_MS = 5_000;

/** The authority's refusal of a `switches` write made from a view that was behind (review M1). */
const STALE_SWITCHES = "stale_write: switches";

const sameKeys = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

function RoleForm({
  existing,
  roles,
  onReload,
}: {
  existing: CustomRoleRow | null;
  roles: CustomRoleRow[];
  onReload: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const labels = useRoleLabels();
  const switchLabel = useSwitchLabels();
  const moduleWords = useModuleWords();
  const modules = useModules();
  const ids = { name: useId(), base: useId(), description: useId() };
  const [name, setName] = useState(existing?.name ?? "");
  const [base, setBase] = useState<(typeof CUSTOM_ROLE_BASES)[number]>(
    existing?.base_role ?? "technician",
  );
  const [description, setDescription] = useState(existing?.description ?? "");
  const [off, setOff] = useState<ReadonlySet<RoleSwitch>>(new Set(existing?.switches ?? []));
  // The role as this page opened: what the switches are judged against. The unticked boxes above
  // are a copy of it, so a save names `switches` only if they changed and says which value it saw —
  // the authority refuses it if the role has changed since, however recently this device synced.
  const [opened] = useState(existing);
  const [problem, setProblem] = useState<RoleNameProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [removing, setRemoving] = useState(false);

  // What is really off: the unticked boxes and what they imply (no costs, no approvals).
  const effective = new Set(closedSwitches(base, off));
  const problemText: Record<RoleNameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${CUSTOM_ROLE_NAME_MAX} characters.`,
    taken: t`There is already a role with this name.`,
  };
  const groupTitle: Record<SwitchGroup, string> = {
    work_orders: t`Work orders`,
    requests: t`Requests`,
    parts: t`Parts and stock`,
    purchasing: t`Purchasing`,
    planning: t`Planning and assets`,
    money: t`Money`,
  };

  function toggle(key: RoleSwitch, allowed: boolean): void {
    setOff((current) => {
      const next = new Set(current);
      if (allowed) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /** Whether the authority has refused this write as `stale_write: switches` (offline: no answer, not refused). */
  async function refusedAsStale(opId: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        sync.syncNow(),
        new Promise((_, reject) => {
          timer = setTimeout(reject, ANSWER_WAIT_MS);
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
    return (
      sync.node?.attention().some((i) => i.op.op_id === opId && i.reason === STALE_SWITCHES) ??
      false
    );
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const clean = name.trim().replace(/\s+/g, " ");
    const found = roleNameProblem(clean, roles, existing?.id ?? null);
    setProblem(found);
    if (found || busy) return;
    setBusy(true);
    setError(null);
    try {
      const switches = closedSwitches(base, off);
      const note = description.trim();
      if (existing && opened) {
        const payload: Record<string, unknown> = {};
        const base: Record<string, string | null> = {};
        if (clean !== opened.name) {
          payload.name = clean;
          base.name = existing.seen.name ?? null;
        }
        const described = note === "" ? null : note;
        if (described !== opened.description) {
          payload.description = described;
          base.description = existing.seen.description ?? null;
        }
        if (!sameKeys(switches, opened.switches)) {
          payload.switches = switches;
          base.switches = opened.seen.switches ?? null;
        }
        if (Object.keys(payload).length > 0) {
          const op = await sync.write({
            entity: "custom_role",
            entity_id: existing.id,
            kind: "update",
            payload: { ...payload, _base: base },
          });
          if ("switches" in payload && (await refusedAsStale(op.op_id))) {
            // Say so here, and leave no card behind: the way on is Reload and save again.
            await sync.discard(op.op_id);
            setStale(true);
            setBusy(false);
            return;
          }
        }
      } else {
        await sync.write({
          entity: "custom_role",
          kind: "create",
          payload: {
            name: clean,
            base_role: base,
            ...(note === "" ? {} : { description: note }),
            switches,
          },
        });
      }
      navigate("/settings/roles");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title={existing ? existing.name : t`New role`}
        description={t`A base role with some things taken away. It never gives more.`}
        actions={
          existing ? (
            <Button variant="danger" onClick={() => setRemoving(true)} data-testid="role-remove">
              <Trans>Remove role</Trans>
            </Button>
          ) : undefined
        }
      />
      <form
        className="settings__form settings__panel"
        onSubmit={(e) => void save(e)}
        noValidate
        aria-label={t`Role`}
        data-testid="role-form"
      >
        <Field
          label={t`Name`}
          htmlFor={ids.name}
          error={problem ? problemText[problem] : undefined}
        >
          <Input
            id={ids.name}
            value={name}
            maxLength={CUSTOM_ROLE_NAME_MAX}
            invalid={problem !== null}
            disabled={busy}
            placeholder={t`e.g. Technician without parts`}
            data-testid="role-name"
            onChange={(e) => {
              setName(e.target.value);
              setProblem(null);
            }}
          />
        </Field>
        <Field
          label={t`Base role`}
          htmlFor={ids.base}
          hint={existing ? t`To change the base role, make a new role.` : undefined}
        >
          <Select
            id={ids.base}
            value={base}
            disabled={busy || existing !== null}
            data-testid="role-base"
            onChange={(e) => setBase(e.target.value as typeof base)}
          >
            {CUSTOM_ROLE_BASES.map((r) => (
              <option key={r} value={r}>
                {labels[r]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Description`} htmlFor={ids.description} optional={t`optional`}>
          <Textarea
            id={ids.description}
            value={description}
            maxLength={CUSTOM_ROLE_DESCRIPTION_MAX}
            rows={2}
            disabled={busy}
            data-testid="role-description"
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <p className="ui-muted settings__note">
          <Trans>
            A custom role only takes things away from its base role. It never gives more.
          </Trans>
        </p>
        {SWITCH_GROUPS.map((group) => {
          const keys = OFFERED_SWITCHES.filter(
            (k) => SWITCH_GROUP[k] === group && switchApplies(k, base),
          );
          if (keys.length === 0) return null;
          return (
            <fieldset key={group} className="settings__module-list" data-group={group}>
              <legend className="settings__subtitle">{groupTitle[group]}</legend>
              {keys.map((key) => {
                const inputId = `${ids.name}-${key}`;
                const module = SWITCH_MODULE[key];
                const implied = effective.has(key) && !off.has(key);
                return (
                  <div key={key} className="settings__module">
                    <label className="settings__check" htmlFor={inputId}>
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={!effective.has(key)}
                        disabled={busy || implied}
                        data-testid={`switch-${key}`}
                        onChange={(e) => toggle(key, e.target.checked)}
                      />
                      {switchLabel[key]}
                    </label>
                    {module && !modules[module] ? (
                      <span className="ui-muted settings__module-line">
                        {t`The ${moduleWords[module].name} module is off.`}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </fieldset>
          );
        })}
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy} data-testid="role-save">
            <Trans>Save</Trans>
          </Button>
          <Button onClick={() => navigate("/settings/roles")} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
          {stale ? (
            <span className="ui-field__error" role="alert" data-testid="role-stale">
              <Trans>This role was changed on another device. Reload and try again.</Trans>{" "}
              <Button onClick={onReload} data-testid="role-reload">
                <Trans>Reload</Trans>
              </Button>
            </span>
          ) : null}
          {error ? (
            <span className="ui-field__error" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      </form>
      {removing && existing ? (
        <RemoveRole
          role={existing}
          busy={busy}
          onClose={() => setRemoving(false)}
          onRemove={async () => {
            setBusy(true);
            setError(null);
            try {
              await sync.write({
                entity: "custom_role",
                entity_id: existing.id,
                kind: "delete",
                payload: {},
              });
              navigate("/settings/roles");
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
              setBusy(false);
              setRemoving(false);
            }
          }}
        />
      ) : null}
    </>
  );
}

/** Remove role: the people who hold it are named and nothing can be confirmed; otherwise one confirm. */
function RemoveRole({
  role,
  busy,
  onClose,
  onRemove,
}: {
  role: CustomRoleRow;
  busy: boolean;
  onClose: () => void;
  onRemove: () => Promise<void>;
}) {
  const { t } = useLingui();
  const holders = useRoleHolders().get(role.id) ?? [];
  const people = usePersonNames();
  const sites = useSiteNames();
  const roleName = role.name;
  const who = holders
    .map((h) => `${people.get(h.person) ?? "?"} (${sites.get(h.site) ?? "?"})`)
    .join(", ");
  return (
    <Dialog
      title={t`Remove the role “${roleName}”?`}
      onClose={onClose}
      closeLabel={t`Close`}
      busy={busy}
      data-testid="role-remove-sheet"
      actions={
        holders.length > 0 ? (
          <Button onClick={onClose}>
            <Trans>Close</Trans>
          </Button>
        ) : (
          <>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => void onRemove()}
              data-testid="role-remove-confirm"
            >
              <Trans>Remove role</Trans>
            </Button>
            <Button disabled={busy} onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
          </>
        )
      }
    >
      {holders.length > 0 ? (
        <p data-testid="role-in-use">
          <Trans>Used by {who}. Give them another role first.</Trans>
        </p>
      ) : (
        <p>
          <Trans>Nobody holds this role. It is removed for everyone.</Trans>
        </p>
      )}
    </Dialog>
  );
}
