CREATE TABLE `dashboard` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`site_id` text,
	`shared` integer DEFAULT false NOT NULL,
	`name` text NOT NULL,
	`items` text NOT NULL,
	`period` text DEFAULT 'month' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `dashboard_person_idx` ON `dashboard` (`person_id`);--> statement-breakpoint
CREATE INDEX `dashboard_site_idx` ON `dashboard` (`site_id`);--> statement-breakpoint
CREATE TABLE `saved_report` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`site_id` text,
	`shared` integer DEFAULT false NOT NULL,
	`name` text NOT NULL,
	`spec` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `saved_report_person_idx` ON `saved_report` (`person_id`);--> statement-breakpoint
CREATE INDEX `saved_report_site_idx` ON `saved_report` (`site_id`);