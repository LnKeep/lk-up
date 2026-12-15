CREATE TABLE `hold_reason_def` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`label` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `hold_reason_def_site_idx` ON `hold_reason_def` (`site_id`);--> statement-breakpoint
CREATE TABLE `approval` (
	`id` text PRIMARY KEY NOT NULL,
	`work_order_id` text NOT NULL,
	`site_id` text NOT NULL,
	`decision` text NOT NULL,
	`amount` real,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `approval_wo_idx` ON `approval` (`work_order_id`,`at`);--> statement-breakpoint
CREATE INDEX `approval_site_idx` ON `approval` (`site_id`);--> statement-breakpoint
ALTER TABLE `work_order` ADD `hold_reason_def_id` text REFERENCES hold_reason_def(id);--> statement-breakpoint
CREATE INDEX `work_order_hold_reason_def_idx` ON `work_order` (`hold_reason_def_id`);