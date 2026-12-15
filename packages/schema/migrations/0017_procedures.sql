CREATE TABLE `procedure` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`title` text NOT NULL,
	`description` text,
	`checklist` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `procedure_site_idx` ON `procedure` (`site_id`);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `procedure_id` text REFERENCES procedure(id);--> statement-breakpoint
ALTER TABLE `work_order` ADD `procedure_id` text REFERENCES procedure(id);