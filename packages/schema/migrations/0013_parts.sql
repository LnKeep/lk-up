CREATE TABLE `part` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`code` text,
	`name` text NOT NULL,
	`description` text,
	`manufacturer` text,
	`manufacturer_part_no` text,
	`unit` text DEFAULT 'pc' NOT NULL,
	`unit_cost` real,
	`min_qty` real,
	`bin` text,
	`category_id` text,
	`photo_blob_sha` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `category`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `part_site_idx` ON `part` (`site_id`);--> statement-breakpoint
CREATE INDEX `part_category_idx` ON `part` (`category_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `part_site_code_uq` ON `part` (`site_id`,`code`);--> statement-breakpoint
CREATE TABLE `part_compatibility` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`part_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `part_compatibility_part_idx` ON `part_compatibility` (`part_id`);--> statement-breakpoint
CREATE INDEX `part_compatibility_asset_idx` ON `part_compatibility` (`asset_id`);--> statement-breakpoint
CREATE INDEX `part_compatibility_site_idx` ON `part_compatibility` (`site_id`);--> statement-breakpoint
CREATE TABLE `storeroom` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`name` text DEFAULT 'Storeroom' NOT NULL,
	`code` text DEFAULT 'MAIN' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `storeroom_site_idx` ON `storeroom` (`site_id`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_component_instance` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`serial` text NOT NULL,
	`name` text NOT NULL,
	`part_id` text,
	`manufacturer` text,
	`model` text,
	`status` text DEFAULT 'spare' NOT NULL,
	`position_id` text,
	`installed_at` integer,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`position_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_component_instance`("id", "site_id", "serial", "name", "part_id", "manufacturer", "model", "status", "position_id", "installed_at", "note", "created_at", "updated_at", "deleted_at", "deleted_by", "_clocks", "_extra") SELECT "id", "site_id", "serial", "name", "part_id", "manufacturer", "model", "status", "position_id", "installed_at", "note", "created_at", "updated_at", "deleted_at", "deleted_by", "_clocks", "_extra" FROM `component_instance`;--> statement-breakpoint
DROP TABLE `component_instance`;--> statement-breakpoint
ALTER TABLE `__new_component_instance` RENAME TO `component_instance`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `component_instance_site_idx` ON `component_instance` (`site_id`);--> statement-breakpoint
CREATE INDEX `component_instance_position_idx` ON `component_instance` (`position_id`);--> statement-breakpoint
CREATE INDEX `component_instance_part_idx` ON `component_instance` (`part_id`);