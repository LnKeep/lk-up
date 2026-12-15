import { z } from "zod";
import { WEEKLY_CAPACITY_MIN_MAX } from "../capacity.ts";
import { ROLE_SWITCHES } from "../custom-roles.ts";
import {
  CUSTOM_ROLE_BASES,
  CUSTOM_ROLE_DESCRIPTION_MAX,
  CUSTOM_ROLE_NAME_MAX,
  CUSTOM_ROLE_SWITCHES_MAX,
  type custom_role,
  type membership,
  PERSON_KINDS,
  type person,
} from "../tables/people.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, ShortText, UlidSchema, updateOf } from "./common.ts";
import { RoleSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

/** Person payload. Secrets never appear here (`person_secret` is server-only). */
export const PersonInsertSchema = z
  .object({
    ...editableCreateBase,
    name: ShortText,
    email: z.email().nullable().optional(),
    hourly_rate: z.number().nonnegative().nullable().optional(),
    locale: z.string().min(2).max(16).nullable().optional(),
    /** Contracts §81.1: minutes a week, 0–10 080; null = the organization's default. */
    weekly_capacity_min: z.number().int().min(0).max(WEEKLY_CAPACITY_MIN_MAX).nullable().optional(),
    /** Contracts §99.2: null = staff; `contractor` only from the server (the matrix refuses nodes). */
    kind: z.enum(PERSON_KINDS).nullable().optional(),
    /** Contracts §99.2: a contractor's site; null for staff. */
    contractor_site_id: UlidSchema.nullable().optional(),
  })
  .strict();
export const PersonUpdateSchema = updateOf(PersonInsertSchema).strict();
export type PersonInsert = z.infer<typeof PersonInsertSchema>;
export type PersonUpdate = z.infer<typeof PersonUpdateSchema>;
type PersonRow = typeof person.$inferInsert;
type _PersonOk = Assert<Extends<PersonInsert, PersonRow>>;
type _PersonKeys = Assert<SameKeys<PersonInsert, Omit<PersonRow, SyncColumns>>>;

/** Contracts §99.2: the person fields only the server writes, and never changes after the create. */
export const CONTRACTOR_PERSON_FIELDS = ["kind", "contractor_site_id"] as const;

/** Fields a person may change on their own row (permissions). */
export const SELF_PERSON_FIELDS = ["name", "email", "locale", "updated_at"] as const;

/**
 * Contracts §81.1: what a manager may change on a person of a site where they are a manager —
 * the hours per week, nothing else (the rest of a person row is the administrator's).
 */
export const MANAGER_PERSON_FIELDS = ["weekly_capacity_min", "updated_at"] as const;

export const MembershipInsertSchema = z
  .object({
    ...editableCreateBase,
    person_id: UlidSchema,
    site_id: UlidSchema,
    role: RoleSchema,
    /**
     * Contracts §118.1: the custom role whose switches are taken away from `role`; null = the
     * built-in role. Live (`custom_role_deleted`) and built on `role` (`custom_role_mismatch`).
     */
    custom_role_id: UlidSchema.nullable().optional(),
  })
  .strict();
export const MembershipUpdateSchema = updateOf(MembershipInsertSchema).strict();
export type MembershipInsert = z.infer<typeof MembershipInsertSchema>;
export type MembershipUpdate = z.infer<typeof MembershipUpdateSchema>;
type MembershipRow = typeof membership.$inferInsert;
type _MembershipOk = Assert<Extends<MembershipInsert, MembershipRow>>;
type _MembershipKeys = Assert<SameKeys<MembershipInsert, Omit<MembershipRow, SyncColumns>>>;

// custom_role (contracts §118.1) ------------------------------------------------------------------

export const CustomRoleNameSchema = z.string().trim().min(1).max(CUSTOM_ROLE_NAME_MAX);

/** One key of the catalog of switches (contracts §118.2). */
export const RoleSwitchSchema = z.enum(ROLE_SWITCHES);

/**
 * The switches a custom role turns **off**: known keys, each once, at most the whole catalog. That
 * each applies to the base and the implications hold is the authority's invariant
 * (`custom_role_switches`), which needs the base role.
 */
export const CustomRoleSwitchesSchema = z
  .array(RoleSwitchSchema)
  .max(CUSTOM_ROLE_SWITCHES_MAX)
  .refine((keys) => new Set(keys).size === keys.length, { message: "switches must be distinct" });

export const CustomRoleBaseSchema = z.enum(CUSTOM_ROLE_BASES);

export const CustomRoleInsertSchema = z
  .object({
    ...editableCreateBase,
    name: CustomRoleNameSchema,
    /** Never `admin`; fixed after the create (`custom_role_base_fixed`). */
    base_role: CustomRoleBaseSchema,
    description: z.string().trim().min(1).max(CUSTOM_ROLE_DESCRIPTION_MAX).nullable().optional(),
    switches: CustomRoleSwitchesSchema.default([]),
  })
  .strict();
export const CustomRoleUpdateSchema = updateOf(CustomRoleInsertSchema).strict();
export type CustomRoleInsert = z.infer<typeof CustomRoleInsertSchema>;
export type CustomRoleUpdate = z.infer<typeof CustomRoleUpdateSchema>;
type CustomRoleRow = typeof custom_role.$inferInsert;
type _CustomRoleOk = Assert<Extends<CustomRoleInsert, CustomRoleRow>>;
type _CustomRoleKeys = Assert<SameKeys<CustomRoleInsert, Omit<CustomRoleRow, SyncColumns>>>;
