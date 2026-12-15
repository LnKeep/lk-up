CREATE TABLE `work_timer` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`person_id` text NOT NULL,
	`started_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `work_timer_wo_idx` ON `work_timer` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `work_timer_person_idx` ON `work_timer` (`person_id`);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `estimate_min` integer;--> statement-breakpoint
ALTER TABLE `work_order` ADD `estimate_min` integer;