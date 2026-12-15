import { z } from "zod";
import { ATTACHMENT_KINDS } from "../tables/blobs.ts";
import { CATEGORY_SCOPES } from "../tables/categories.ts";
import { COMPONENT_STATUSES, INSTALLATION_ACTIONS } from "../tables/components.ts";
import { ASSET_KINDS, ASSET_STATUSES, CRITICALITIES } from "../tables/core.ts";
import { CUSTOM_FIELD_ENTITIES, CUSTOM_FIELD_KINDS } from "../tables/custom-fields.ts";
import {
  DOCUMENT_ACCESS_CLASSES,
  DOCUMENT_KINDS,
  DOCUMENT_LINK_ENTITIES,
} from "../tables/documents.ts";
import { DOWNTIME_REASONS, DOWNTIME_SOURCES } from "../tables/downtime.ts";
import { METER_KINDS } from "../tables/meters.ts";
import {
  NOTIFICATION_ENTITIES,
  NOTIFICATION_KINDS,
  NOTIFY_CHANNELS,
} from "../tables/notifications.ts";
import { NODE_KINDS, ROLES } from "../tables/people.ts";
import {
  CHECKLIST_ITEM_KINDS,
  PM_INTERVAL_UNITS,
  PM_MODES,
  PM_SCHEDULE_MODES,
  SHOW_IF_ANSWERS,
  SIGNATURE_MEANINGS,
} from "../tables/pm.ts";
import { REQUEST_KINDS, REQUEST_STATUSES } from "../tables/requests.ts";
import { OP_KINDS } from "../tables/sync.ts";
import {
  ATTACHABLE_ENTITIES,
  COMMENT_KINDS,
  COMMENTABLE_ENTITIES,
  HOLD_REASONS,
  MOVEMENT_REASONS,
  PRIORITIES,
  WO_STATUSES,
  WO_TYPES,
} from "../tables/work.ts";

export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

export const WoStatusSchema = z.enum(WO_STATUSES);
export type WoStatus = z.infer<typeof WoStatusSchema>;

export const WoTypeSchema = z.enum(WO_TYPES);
export type WoType = z.infer<typeof WoTypeSchema>;

export const RequestStatusSchema = z.enum(REQUEST_STATUSES);
export type RequestStatus = z.infer<typeof RequestStatusSchema>;
export const RequestKindSchema = z.enum(REQUEST_KINDS);
export type RequestKind = z.infer<typeof RequestKindSchema>;

export const HoldReasonSchema = z.enum(HOLD_REASONS);
export type HoldReason = z.infer<typeof HoldReasonSchema>;

export const PrioritySchema = z.enum(PRIORITIES);
export type Priority = z.infer<typeof PrioritySchema>;

export const AssetKindSchema = z.enum(ASSET_KINDS);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const AssetStatusSchema = z.enum(ASSET_STATUSES);
export type AssetStatus = z.infer<typeof AssetStatusSchema>;

export const CriticalitySchema = z.enum(CRITICALITIES);
export type Criticality = z.infer<typeof CriticalitySchema>;

export const MovementReasonSchema = z.enum(MOVEMENT_REASONS);
export type MovementReason = z.infer<typeof MovementReasonSchema>;

export const OpKindSchema = z.enum(OP_KINDS);
export type OpKind = z.infer<typeof OpKindSchema>;

export const NodeKindSchema = z.enum(NODE_KINDS);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const CommentableEntitySchema = z.enum(COMMENTABLE_ENTITIES);
export type CommentableEntity = z.infer<typeof CommentableEntitySchema>;

export const CommentKindSchema = z.enum(COMMENT_KINDS);
export type CommentKind = z.infer<typeof CommentKindSchema>;

/** Contracts §87.1: what an attachment hangs on — the commentable entities and a certification. */
export const AttachableEntitySchema = z.enum(ATTACHABLE_ENTITIES);
export type AttachableEntity = z.infer<typeof AttachableEntitySchema>;

export const AttachmentKindSchema = z.enum(ATTACHMENT_KINDS);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const NotificationKindSchema = z.enum(NOTIFICATION_KINDS);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NotificationEntitySchema = z.enum(NOTIFICATION_ENTITIES);
export type NotificationEntity = z.infer<typeof NotificationEntitySchema>;

export const NotifyChannelSchema = z.enum(NOTIFY_CHANNELS);
export type NotifyChannel = z.infer<typeof NotifyChannelSchema>;

export const PmIntervalUnitSchema = z.enum(PM_INTERVAL_UNITS);
export type PmIntervalUnit = z.infer<typeof PmIntervalUnitSchema>;

export const PmModeSchema = z.enum(PM_MODES);
export type PmMode = z.infer<typeof PmModeSchema>;
/** A schedule's `mode`: a calendar mode or `meter` (contracts §54). */
export const PmScheduleModeSchema = z.enum(PM_SCHEDULE_MODES);
export type PmScheduleMode = z.infer<typeof PmScheduleModeSchema>;

export const ChecklistItemKindSchema = z.enum(CHECKLIST_ITEM_KINDS);
export type ChecklistItemKind = z.infer<typeof ChecklistItemKindSchema>;
export const ShowIfAnswerSchema = z.enum(SHOW_IF_ANSWERS);
export type ShowIfAnswer = z.infer<typeof ShowIfAnswerSchema>;
/** What a signature means (contracts §108.4). */
export const SignatureMeaningSchema = z.enum(SIGNATURE_MEANINGS);

export const CategoryScopeSchema = z.enum(CATEGORY_SCOPES);
export type CategoryScope = z.infer<typeof CategoryScopeSchema>;

export const DowntimeReasonSchema = z.enum(DOWNTIME_REASONS);
export type DowntimeReason = z.infer<typeof DowntimeReasonSchema>;

export const DowntimeSourceSchema = z.enum(DOWNTIME_SOURCES);

export const MeterKindSchema = z.enum(METER_KINDS);
export type MeterKind = z.infer<typeof MeterKindSchema>;

export const DocumentKindSchema = z.enum(DOCUMENT_KINDS);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const DocumentAccessClassSchema = z.enum(DOCUMENT_ACCESS_CLASSES);
export type DocumentAccessClass = z.infer<typeof DocumentAccessClassSchema>;

export const DocumentLinkEntitySchema = z.enum(DOCUMENT_LINK_ENTITIES);
export type DocumentLinkEntity = z.infer<typeof DocumentLinkEntitySchema>;

export const ComponentStatusSchema = z.enum(COMPONENT_STATUSES);
export type ComponentStatus = z.infer<typeof ComponentStatusSchema>;

export const InstallationActionSchema = z.enum(INSTALLATION_ACTIONS);
export type InstallationAction = z.infer<typeof InstallationActionSchema>;

export const CustomFieldEntitySchema = z.enum(CUSTOM_FIELD_ENTITIES);
export type CustomFieldEntity = z.infer<typeof CustomFieldEntitySchema>;

export const CustomFieldKindSchema = z.enum(CUSTOM_FIELD_KINDS);
export type CustomFieldKindValue = z.infer<typeof CustomFieldKindSchema>;
