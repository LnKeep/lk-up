CREATE TABLE `custom_role` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`base_role` text NOT NULL,
	`description` text,
	`switches` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text
);
--> statement-breakpoint
ALTER TABLE `membership` ADD `custom_role_id` text REFERENCES custom_role(id);