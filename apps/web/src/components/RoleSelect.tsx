// The role select of a membership (contracts §118.10): the built-in roles in `ROLES` order, and under
// each its live custom roles — «Technician › Technician without parts». A choice is one pair, the base
// role and the custom role (null for a built-in one); admin has no custom roles, since a custom role
// is never built on it. A membership that still names a role the view no longer lists shows it, so the
// select never lies about what the record holds.

import { useLingui } from "@lingui/react/macro";
import { ROLES, type Role } from "@lkup/schema";
import { Select } from "@lkup/ui";
import { useCustomRoles } from "../lib/use-custom-roles.ts";
import { useRoleLabels } from "../pages/settings/shared.tsx";

export interface RoleChoice {
  role: Role;
  /** The custom role this choice is, or null for the built-in role. */
  customRoleId: string | null;
}

const CUSTOM = "custom:";

export function RoleSelect({
  value,
  onChange,
  disabled,
  id,
  ariaLabel,
}: {
  value: RoleChoice;
  onChange: (choice: RoleChoice) => void;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
}) {
  const { t } = useLingui();
  const labels = useRoleLabels();
  const roles = useCustomRoles();
  const current = value.customRoleId !== null ? roles.byId.get(value.customRoleId) : undefined;
  const select = value.customRoleId !== null ? `${CUSTOM}${value.customRoleId}` : value.role;
  return (
    <Select
      id={id}
      aria-label={ariaLabel}
      value={select}
      disabled={disabled}
      onChange={(e) => {
        const next = e.target.value;
        if (next.startsWith(CUSTOM)) {
          const row = roles.byId.get(next.slice(CUSTOM.length));
          if (row) onChange({ role: row.base_role, customRoleId: row.id });
          return;
        }
        onChange({ role: next as Role, customRoleId: null });
      }}
    >
      {ROLES.flatMap((r) => [
        <option key={r} value={r}>
          {labels[r]}
        </option>,
        ...roles.live
          .filter((c) => c.base_role === r)
          .map((c) => (
            <option key={c.id} value={`${CUSTOM}${c.id}`}>
              {`${labels[r]} › ${c.name}`}
            </option>
          )),
        ...(value.customRoleId !== null && value.role === r && (!current || current.deleted)
          ? [
              <option key="gone" value={`${CUSTOM}${value.customRoleId}`}>
                {`${labels[r]} › ${current?.name ?? t`a removed role`}`}
              </option>,
            ]
          : []),
      ])}
    </Select>
  );
}
