CREATE TABLE `password_reset` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `password_reset_person_idx` ON `password_reset` (`person_id`);--> statement-breakpoint
ALTER TABLE `category` ADD `responsible_id` text REFERENCES person(id);--> statement-breakpoint
ALTER TABLE `custom_field_def` ADD `on_report` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `custom_field_def` ADD `required` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `request` ADD `category_id` text REFERENCES category(id);