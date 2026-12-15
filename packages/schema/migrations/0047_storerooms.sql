CREATE TABLE `part_storeroom_limits` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`part_id` text NOT NULL,
	`storeroom_id` text NOT NULL,
	`min_qty` real,
	`max_qty` real,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`storeroom_id`) REFERENCES `storeroom`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `part_storeroom_limits_part_idx` ON `part_storeroom_limits` (`part_id`);--> statement-breakpoint
CREATE INDEX `part_storeroom_limits_room_idx` ON `part_storeroom_limits` (`storeroom_id`);--> statement-breakpoint
CREATE INDEX `part_storeroom_limits_site_idx` ON `part_storeroom_limits` (`site_id`);--> statement-breakpoint
ALTER TABLE `storeroom` ADD `location_id` text REFERENCES location(id);--> statement-breakpoint
ALTER TABLE `inventory_movement` ADD `transfer_id` text;