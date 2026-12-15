PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_part` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`code` text,
	`name` text NOT NULL,
	`description` text,
	`manufacturer` text,
	`manufacturer_part_no` text,
	`unit` text DEFAULT 'pc' NOT NULL,
	`unit_cost` real,
	`min_qty` real,
	`max_qty` real,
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
INSERT INTO `__new_part`("id", "site_id", "code", "name", "description", "manufacturer", "manufacturer_part_no", "unit", "unit_cost", "min_qty", "max_qty", "bin", "category_id", "photo_blob_sha", "created_at", "updated_at", "deleted_at", "deleted_by", "_clocks", "_extra") SELECT "id", "site_id", "code", "name", "description", "manufacturer", "manufacturer_part_no", "unit", "unit_cost", "min_qty", "max_qty", "bin", "category_id", "photo_blob_sha", "created_at", "updated_at", "deleted_at", "deleted_by", "_clocks", "_extra" FROM `part`;--> statement-breakpoint
DROP TABLE `part`;--> statement-breakpoint
ALTER TABLE `__new_part` RENAME TO `part`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `part_site_idx` ON `part` (`site_id`);--> statement-breakpoint
CREATE INDEX `part_category_idx` ON `part` (`category_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `part_site_code_uq` ON `part` (`site_id`,`code`);