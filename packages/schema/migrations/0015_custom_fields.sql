CREATE TABLE `custom_field_def` (
	`id` text PRIMARY KEY NOT NULL,
	`entity` text NOT NULL,
	`key` text NOT NULL,
	`label` text NOT NULL,
	`kind` text NOT NULL,
	`options` text,
	`required_on_close` integer DEFAULT false NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text
);
--> statement-breakpoint
CREATE INDEX `custom_field_def_entity_idx` ON `custom_field_def` (`entity`,`position`);--> statement-breakpoint
CREATE TABLE `custom_field_value` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`def_id` text NOT NULL,
	`value` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`def_id`) REFERENCES `custom_field_def`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `custom_field_value_record_idx` ON `custom_field_value` (`entity`,`entity_id`);--> statement-breakpoint
CREATE INDEX `custom_field_value_def_idx` ON `custom_field_value` (`def_id`);--> statement-breakpoint
CREATE INDEX `custom_field_value_site_idx` ON `custom_field_value` (`site_id`);