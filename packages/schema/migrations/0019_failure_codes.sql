CREATE TABLE `downtime_seen` (
	`event_id` text PRIMARY KEY NOT NULL,
	`started_seen_at` integer,
	`ended_seen_at` integer,
	`resolved` text,
	FOREIGN KEY (`event_id`) REFERENCES `downtime_event`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `failure_code` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text
);
--> statement-breakpoint
CREATE INDEX `failure_code_kind_idx` ON `failure_code` (`kind`,`code`);--> statement-breakpoint
ALTER TABLE `work_order` ADD `problem_code_id` text REFERENCES failure_code(id);--> statement-breakpoint
ALTER TABLE `work_order` ADD `cause_code_id` text REFERENCES failure_code(id);--> statement-breakpoint
ALTER TABLE `work_order` ADD `action_code_id` text REFERENCES failure_code(id);--> statement-breakpoint
ALTER TABLE `work_order` ADD `rca` text;