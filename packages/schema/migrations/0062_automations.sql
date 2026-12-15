CREATE TABLE `automation_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`site_id` text,
	`position` integer NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`trigger_kind` text NOT NULL,
	`trigger` text NOT NULL,
	`after_min` integer,
	`repeat_min` integer,
	`repeat_max` integer DEFAULT 0 NOT NULL,
	`conditions` text NOT NULL,
	`actions` text NOT NULL,
	`owner_id` text NOT NULL,
	`active_since` integer NOT NULL,
	`paused_reason` text,
	`paused_at` integer,
	`failures` integer DEFAULT 0 NOT NULL,
	`last_run_at` integer,
	`last_status` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`owner_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `automation_rule_site_idx` ON `automation_rule` (`site_id`);--> statement-breakpoint
CREATE TABLE `automation_run` (
	`id` text PRIMARY KEY NOT NULL,
	`rule_id` text NOT NULL,
	`rule_name` text NOT NULL,
	`trigger` text NOT NULL,
	`source` text NOT NULL,
	`step` integer DEFAULT 0 NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`site_id` text,
	`epoch` text,
	`seq` integer,
	`minutes` integer,
	`plan` text NOT NULL,
	`results` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer,
	`error` text,
	`created_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_run_source_uq` ON `automation_run` (`rule_id`,`source`,`step`);--> statement-breakpoint
CREATE INDEX `automation_run_due_idx` ON `automation_run` (`status`,`next_at`);--> statement-breakpoint
CREATE INDEX `automation_run_rule_idx` ON `automation_run` (`rule_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `automation_run_record_idx` ON `automation_run` (`entity`,`entity_id`);--> statement-breakpoint
CREATE TABLE `automation_timer` (
	`id` text PRIMARY KEY NOT NULL,
	`rule_id` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`site_id` text,
	`state_key` text NOT NULL,
	`since` integer NOT NULL,
	`anchor_at` integer NOT NULL,
	`step` integer DEFAULT 0 NOT NULL,
	`next_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_timer_key_uq` ON `automation_timer` (`rule_id`,`entity_id`,`state_key`);--> statement-breakpoint
CREATE INDEX `automation_timer_due_idx` ON `automation_timer` (`next_at`);--> statement-breakpoint
CREATE INDEX `automation_timer_record_idx` ON `automation_timer` (`entity_id`);--> statement-breakpoint
ALTER TABLE `change_log` ADD `rule_id` text;--> statement-breakpoint
ALTER TABLE `change_log` ADD `rule_name` text;