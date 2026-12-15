import { z } from "zod";
import { TEAM_KINDS, TEAM_MEMBERS_MAX, TEAM_NAME_MAX, type team } from "../tables/teams.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// team (contracts §69) -------------------------------------------------------------------------

export const TeamNameSchema = z.string().trim().min(1).max(TEAM_NAME_MAX);

/** The members of a team: person ids, at most 100, each once. */
export const TeamMemberIdsSchema = z
  .array(UlidSchema)
  .max(TEAM_MEMBERS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: "member ids must be distinct" });

const teamFields = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    name: TeamNameSchema,
    member_ids: TeamMemberIdsSchema,
    /** One of the members (the authority's `team_lead_not_member` on the merged record). */
    lead_id: UlidSchema.nullable().optional(),
    /** Contracts §172.2: `washdown` = the Washdown crew; null = a plain team. */
    kind: z.enum(TEAM_KINDS).nullable().optional(),
  })
  .strict();

const leadIsMember = (v: { member_ids?: string[]; lead_id?: string | null }) =>
  v.lead_id == null || v.member_ids === undefined || v.member_ids.includes(v.lead_id);
const leadIsMemberMessage = { message: "the lead must be a member", path: ["lead_id"] };

export const TeamInsertSchema = teamFields.refine(leadIsMember, leadIsMemberMessage);
export const TeamUpdateSchema = updateOf(teamFields)
  .strict()
  .refine(leadIsMember, leadIsMemberMessage);
export type TeamInsert = z.infer<typeof TeamInsertSchema>;
export type TeamUpdate = z.infer<typeof TeamUpdateSchema>;
type TeamRow = typeof team.$inferInsert;
type _TeamOk = Assert<Extends<TeamInsert, TeamRow>>;
type _TeamKeys = Assert<SameKeys<TeamInsert, Omit<TeamRow, SyncColumns>>>;
