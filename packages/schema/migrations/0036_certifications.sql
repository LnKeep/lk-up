CREATE TABLE `person_certification` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`skill_id` text NOT NULL,
	`valid_until` text,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`skill_id`) REFERENCES `skill`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `person_certification_person_idx` ON `person_certification` (`person_id`);--> statement-breakpoint
CREATE INDEX `person_certification_skill_idx` ON `person_certification` (`skill_id`);--> statement-breakpoint
CREATE TABLE `skill` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `skill_site_idx` ON `skill` (`site_id`);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `required_skill_ids` text;--> statement-breakpoint
ALTER TABLE `work_order` ADD `required_skill_ids` text;