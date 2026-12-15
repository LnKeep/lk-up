CREATE TABLE `team` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`name` text NOT NULL,
	`member_ids` text NOT NULL,
	`lead_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lead_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `team_site_idx` ON `team` (`site_id`);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `team_id` text REFERENCES team(id);--> statement-breakpoint
ALTER TABLE `work_order` ADD `team_id` text REFERENCES team(id);--> statement-breakpoint
CREATE INDEX `work_order_team_idx` ON `work_order` (`team_id`);