CREATE TABLE `work_order_asset` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`skipped_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `work_order_asset_wo_idx` ON `work_order_asset` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `work_order_asset_asset_idx` ON `work_order_asset` (`asset_id`);--> statement-breakpoint
ALTER TABLE `checklist_result` ADD `asset_id` text REFERENCES asset(id);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `asset_ids` text;