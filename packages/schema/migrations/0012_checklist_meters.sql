CREATE TABLE `meter` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`name` text NOT NULL,
	`unit` text NOT NULL,
	`kind` text DEFAULT 'counter' NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `meter_site_idx` ON `meter` (`site_id`);--> statement-breakpoint
CREATE INDEX `meter_asset_idx` ON `meter` (`asset_id`);--> statement-breakpoint
CREATE TABLE `meter_reading` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`meter_id` text NOT NULL,
	`value` real NOT NULL,
	`read_at` integer NOT NULL,
	`work_order_id` text,
	`note` text,
	`reset` integer DEFAULT false NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`meter_id`) REFERENCES `meter`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `meter_reading_meter_idx` ON `meter_reading` (`meter_id`,`read_at`);--> statement-breakpoint
CREATE INDEX `meter_reading_site_idx` ON `meter_reading` (`site_id`);--> statement-breakpoint
ALTER TABLE `checklist_result` ADD `value` real;--> statement-breakpoint
ALTER TABLE `checklist_result` ADD `blob_sha` text;--> statement-breakpoint
ALTER TABLE `work_order` ADD `source_work_order_id` text;