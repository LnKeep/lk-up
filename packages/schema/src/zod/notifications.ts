import { z } from "zod";
import type { notification } from "../tables/notifications.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, UnixMsSchema, updateOf } from "./common.ts";
import { NotificationEntitySchema, NotificationKindSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// notification (contracts §25) ---------------------------------------------------------------

/**
 * At most this many params, each a short string, a number or null: numbers, titles, names. The
 * daily digest is the widest: the site and its date and one number per count (contracts §73.1,
 * §169.3: 18 of them now), so the bound is 24; only the server writes a notification and a device
 * does not re-validate what it pulls, so an older build reads a wider digest as it reads a short one.
 */
export const NOTIFICATION_PARAMS_MAX = 24;

export const NotificationParamsSchema = z
  .record(z.string().min(1).max(40), z.union([z.string().max(500), z.number().finite(), z.null()]))
  .refine((v) => Object.keys(v).length <= NOTIFICATION_PARAMS_MAX, {
    message: `at most ${NOTIFICATION_PARAMS_MAX} params`,
  });

const notificationFields = z
  .object({
    ...editableCreateBase,
    person_id: UlidSchema,
    kind: NotificationKindSchema,
    entity: NotificationEntitySchema,
    entity_id: UlidSchema,
    params: NotificationParamsSchema.nullable().optional(),
    read_at: UnixMsSchema.nullable().optional(),
  })
  .strict();

/** Create payload: only the server writes one (instance-signed; the matrix refuses clients). */
export const NotificationInsertSchema = notificationFields;
export const NotificationUpdateSchema = updateOf(notificationFields).strict();
export type NotificationInsert = z.infer<typeof NotificationInsertSchema>;
export type NotificationUpdate = z.infer<typeof NotificationUpdateSchema>;
type NotificationRow = typeof notification.$inferInsert;
type _NotificationOk = Assert<Extends<NotificationInsert, NotificationRow>>;
type _NotificationKeys = Assert<SameKeys<NotificationInsert, Omit<NotificationRow, SyncColumns>>>;

/** Fields the recipient may change on their own notification (permissions): when it was read. */
export const RECIPIENT_NOTIFICATION_FIELDS = ["read_at", "updated_at"] as const;
