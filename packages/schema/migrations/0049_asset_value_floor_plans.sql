CREATE TABLE `floor_plan_pin` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`location_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`x` real NOT NULL,
	`y` real NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `location`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `floor_plan_pin_site_idx` ON `floor_plan_pin` (`site_id`);--> statement-breakpoint
CREATE INDEX `floor_plan_pin_location_idx` ON `floor_plan_pin` (`location_id`);--> statement-breakpoint
CREATE INDEX `floor_plan_pin_asset_idx` ON `floor_plan_pin` (`asset_id`);--> statement-breakpoint
ALTER TABLE `asset_template` ADD `expected_life_months` integer;--> statement-breakpoint
ALTER TABLE `asset` ADD `purchase_date` text;--> statement-breakpoint
ALTER TABLE `asset` ADD `purchase_cost` real;--> statement-breakpoint
ALTER TABLE `asset` ADD `expected_life_months` integer;--> statement-breakpoint
ALTER TABLE `location` ADD `plan_blob_sha` text;