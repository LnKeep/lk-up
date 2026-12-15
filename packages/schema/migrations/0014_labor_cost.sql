CREATE TABLE `additional_cost` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`amount` real NOT NULL,
	`label` text NOT NULL,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `additional_cost_wo_idx` ON `additional_cost` (`work_order_id`,`at`);--> statement-breakpoint
CREATE INDEX `additional_cost_site_idx` ON `additional_cost` (`site_id`);--> statement-breakpoint
CREATE TABLE `labor_entry` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`person_id` text NOT NULL,
	`minutes` integer NOT NULL,
	`rate_at` real,
	`worked_on` integer NOT NULL,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `labor_entry_wo_idx` ON `labor_entry` (`work_order_id`,`at`);--> statement-breakpoint
CREATE INDEX `labor_entry_site_idx` ON `labor_entry` (`site_id`);--> statement-breakpoint
CREATE INDEX `labor_entry_person_idx` ON `labor_entry` (`person_id`,`worked_on`);--> statement-breakpoint
ALTER TABLE `work_order` ADD `helper_ids` text;