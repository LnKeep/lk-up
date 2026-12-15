CREATE TABLE `checklist_result` (
	`id` text PRIMARY KEY NOT NULL,
	`work_order_id` text NOT NULL,
	`item_id` text NOT NULL,
	`pass` integer,
	`text` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `checklist_result_wo_idx` ON `checklist_result` (`work_order_id`,`at`);--> statement-breakpoint
CREATE TABLE `pm_schedule` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text,
	`title` text NOT NULL,
	`description` text,
	`priority` text DEFAULT 'medium' NOT NULL,
	`assignee_id` text,
	`interval_count` integer NOT NULL,
	`interval_unit` text NOT NULL,
	`mode` text DEFAULT 'fixed' NOT NULL,
	`start_at` integer NOT NULL,
	`lead_days` integer DEFAULT 3 NOT NULL,
	`checklist` text,
	`active` integer DEFAULT true NOT NULL,
	`next_due_at` integer,
	`last_work_order_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assignee_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`last_work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `pm_schedule_site_idx` ON `pm_schedule` (`site_id`);--> statement-breakpoint
CREATE INDEX `pm_schedule_asset_idx` ON `pm_schedule` (`asset_id`);--> statement-breakpoint
ALTER TABLE `work_order` ADD `source_pm_id` text;--> statement-breakpoint
CREATE INDEX `work_order_source_pm_idx` ON `work_order` (`source_pm_id`);