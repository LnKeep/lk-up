CREATE TABLE `lk_device_event` (
	`link_id` text NOT NULL,
	`event_id` text NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`content_hash` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`downtime_id` text,
	`received_at` integer NOT NULL,
	PRIMARY KEY(`link_id`, `event_id`),
	FOREIGN KEY (`link_id`) REFERENCES `lk_device_link`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `lk_device_event_received_idx` ON `lk_device_event` (`received_at`);--> statement-breakpoint
CREATE TABLE `lk_device_link` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`asset_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`hint` text NOT NULL,
	`device_id` text,
	`device_name` text,
	`software` text,
	`open_downtime_id` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`bound_at` integer,
	`last_seen_at` integer,
	`revoked_at` integer,
	`revoked_by` text,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lk_device_link_hash_uq` ON `lk_device_link` (`token_hash`);--> statement-breakpoint
CREATE INDEX `lk_device_link_asset_idx` ON `lk_device_link` (`asset_id`);