import { z } from "zod";
import {
  COMPONENT_NOTE_MAX,
  COMPONENT_SERIAL_MAX,
  type component_instance,
  type installation_record,
} from "../tables/components.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  ShortText,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import { ComponentStatusSchema, InstallationActionSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// component_instance (contracts §37) --------------------------------------------------------

/** A serial as typed on the nameplate: trimmed, 1–80 characters. */
export const ComponentSerial = z.string().trim().min(1).max(COMPONENT_SERIAL_MAX);

/**
 * Create payload. Where the instance may be is the authority's business (`position_invalid`,
 * `position_occupied`, `duplicate_serial`), not the schema's: an update may carry `status` alone.
 */
export const ComponentInstanceInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    serial: ComponentSerial,
    name: ShortText,
    part_id: UlidSchema.nullable().optional(),
    manufacturer: ShortText.nullable().optional(),
    model: ShortText.nullable().optional(),
    status: ComponentStatusSchema.default("spare"),
    position_id: UlidSchema.nullable().optional(),
    installed_at: UnixMsSchema.nullable().optional(),
    note: z.string().trim().min(1).max(COMPONENT_NOTE_MAX).nullable().optional(),
  })
  .strict();
export const ComponentInstanceUpdateSchema = updateOf(ComponentInstanceInsertSchema).strict();
export type ComponentInstanceInsert = z.infer<typeof ComponentInstanceInsertSchema>;
export type ComponentInstanceUpdate = z.infer<typeof ComponentInstanceUpdateSchema>;
type ComponentRow = typeof component_instance.$inferInsert;
type _ComponentOk = Assert<Extends<ComponentInstanceInsert, ComponentRow>>;
type _ComponentKeys = Assert<SameKeys<ComponentInstanceInsert, Omit<ComponentRow, SyncColumns>>>;

// installation_record (contracts §37) -------------------------------------------------------

const installationFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  instance_id: UlidSchema,
  position_id: UlidSchema,
  action: InstallationActionSchema,
  work_order_id: UlidSchema.nullable().optional(),
  note: z.string().trim().min(1).max(COMPONENT_NOTE_MAX).nullable().optional(),
});
const installationPair = appendPair(installationFields);
export const InstallationRecordAppendSchema = installationPair.append;
export const InstallationRecordRetractSchema = installationPair.retract;
export type InstallationRecordAppend = z.infer<typeof InstallationRecordAppendSchema>;
type InstallationRow = typeof installation_record.$inferInsert;
type _InstallationOk = Assert<Extends<InstallationRecordAppend, InstallationRow>>;
type _InstallationKeys = Assert<SameKeys<InstallationRecordAppend, InstallationRow>>;
