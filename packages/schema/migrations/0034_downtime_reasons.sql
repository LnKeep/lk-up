CREATE TABLE `downtime_reason_def` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`label` text NOT NULL,
	`planned` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `downtime_reason_def_site_idx` ON `downtime_reason_def` (`site_id`);--> statement-breakpoint
ALTER TABLE `downtime_event` ADD `reason_def_id` text REFERENCES downtime_reason_def(id);--> statement-breakpoint
CREATE INDEX `downtime_event_reason_def_idx` ON `downtime_event` (`reason_def_id`);