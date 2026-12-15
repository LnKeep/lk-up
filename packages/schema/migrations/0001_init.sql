CREATE TABLE `attachment_link` (
	`id` text PRIMARY KEY NOT NULL,
	`blob_sha` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text
);
--> statement-breakpoint
CREATE INDEX `attachment_link_entity_idx` ON `attachment_link` (`entity`,`entity_id`);--> statement-breakpoint
CREATE INDEX `attachment_link_blob_idx` ON `attachment_link` (`blob_sha`);--> statement-breakpoint
CREATE TABLE `blobs` (
	`sha256` text PRIMARY KEY NOT NULL,
	`size` integer NOT NULL,
	`mime` text NOT NULL,
	`created_at` integer NOT NULL,
	`created_by` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `asset` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`location_id` text,
	`parent_id` text,
	`name` text NOT NULL,
	`code` text,
	`kind` text DEFAULT 'machine' NOT NULL,
	`manufacturer` text,
	`model` text,
	`serial` text,
	`status` text DEFAULT 'operational' NOT NULL,
	`criticality` text,
	`photo_blob_sha` text,
	`completeness` real,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `location`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `asset_site_idx` ON `asset` (`site_id`);--> statement-breakpoint
CREATE INDEX `asset_location_idx` ON `asset` (`location_id`);--> statement-breakpoint
CREATE INDEX `asset_parent_idx` ON `asset` (`parent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `asset_site_code_uq` ON `asset` (`site_id`,`code`);--> statement-breakpoint
CREATE TABLE `location` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`parent_id` text,
	`name` text NOT NULL,
	`code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_id`) REFERENCES `location`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `location_site_idx` ON `location` (`site_id`);--> statement-breakpoint
CREATE INDEX `location_parent_idx` ON `location` (`parent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `location_site_code_uq` ON `location` (`site_id`,`code`);--> statement-breakpoint
CREATE TABLE `org` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`currency` text,
	`settings` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text
);
--> statement-breakpoint
CREATE TABLE `site` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`code` text,
	`timezone` text NOT NULL,
	`locale` text NOT NULL,
	`currency` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`org_id`) REFERENCES `org`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `site_org_idx` ON `site` (`org_id`);--> statement-breakpoint
CREATE TABLE `membership` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`site_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `membership_person_site_uq` ON `membership` (`person_id`,`site_id`);--> statement-breakpoint
CREATE INDEX `membership_site_idx` ON `membership` (`site_id`);--> statement-breakpoint
CREATE TABLE `node` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text,
	`kind` text NOT NULL,
	`public_key` text NOT NULL,
	`label` text,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `node_person_idx` ON `node` (`person_id`);--> statement-breakpoint
CREATE TABLE `person` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text,
	`hourly_rate` real,
	`locale` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text
);
--> statement-breakpoint
CREATE TABLE `person_secret` (
	`person_id` text PRIMARY KEY NOT NULL,
	`pin_hash` text,
	`password_hash` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`person_id` text NOT NULL,
	`role` text NOT NULL,
	`node_id` text NOT NULL,
	`station_id` text,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_uq` ON `session` (`token_hash`);--> statement-breakpoint
CREATE INDEX `session_person_idx` ON `session` (`person_id`);--> statement-breakpoint
CREATE TABLE `counters` (
	`name` text PRIMARY KEY NOT NULL,
	`value` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `epochs` (
	`id` text PRIMARY KEY NOT NULL,
	`restored_from_epoch` text,
	`restored_seq` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `ops` (
	`op_id` text PRIMARY KEY NOT NULL,
	`hlc` text NOT NULL,
	`node_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`schema_v` integer NOT NULL,
	`sig` text NOT NULL,
	`epoch_id` text,
	`server_seq` integer,
	`content_hash` text,
	`result` text,
	`received_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ops_epoch_seq_uq` ON `ops` (`epoch_id`,`server_seq`);--> statement-breakpoint
CREATE INDEX `ops_entity_idx` ON `ops` (`entity`,`entity_id`);--> statement-breakpoint
CREATE INDEX `ops_hlc_idx` ON `ops` (`hlc`);--> statement-breakpoint
CREATE TABLE `comment` (
	`id` text PRIMARY KEY NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`body` text NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text
);
--> statement-breakpoint
CREATE INDEX `comment_entity_idx` ON `comment` (`entity`,`entity_id`,`at`);--> statement-breakpoint
CREATE TABLE `inventory_movement` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`part_id` text NOT NULL,
	`storeroom_id` text NOT NULL,
	`delta` real NOT NULL,
	`reason` text NOT NULL,
	`work_order_id` text,
	`note` text,
	`unit_cost_at` real,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `inventory_movement_part_idx` ON `inventory_movement` (`part_id`,`storeroom_id`,`at`);--> statement-breakpoint
CREATE INDEX `inventory_movement_wo_idx` ON `inventory_movement` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `inventory_movement_site_idx` ON `inventory_movement` (`site_id`);--> statement-breakpoint
CREATE TABLE `wo_status_transition` (
	`id` text PRIMARY KEY NOT NULL,
	`work_order_id` text NOT NULL,
	`from_status` text NOT NULL,
	`to_status` text NOT NULL,
	`reason` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `wo_status_transition_wo_idx` ON `wo_status_transition` (`work_order_id`,`at`);--> statement-breakpoint
CREATE TABLE `work_order` (
	`id` text PRIMARY KEY NOT NULL,
	`number` text,
	`type` text DEFAULT 'corrective' NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text,
	`title` text NOT NULL,
	`description` text,
	`status` text DEFAULT 'open' NOT NULL,
	`hold_reason` text,
	`priority` text DEFAULT 'medium' NOT NULL,
	`due_at` integer,
	`assignee_id` text,
	`source_request_id` text,
	`cause` text,
	`action` text,
	`closed_at` integer,
	`closed_by` text,
	`checklist_snapshot` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assignee_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `work_order_number_uq` ON `work_order` (`number`);--> statement-breakpoint
CREATE INDEX `work_order_site_idx` ON `work_order` (`site_id`);--> statement-breakpoint
CREATE INDEX `work_order_asset_idx` ON `work_order` (`asset_id`);--> statement-breakpoint
CREATE INDEX `work_order_assignee_idx` ON `work_order` (`assignee_id`);--> statement-breakpoint
CREATE INDEX `work_order_status_idx` ON `work_order` (`site_id`,`status`);