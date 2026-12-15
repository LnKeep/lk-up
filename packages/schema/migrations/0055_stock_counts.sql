CREATE TABLE `stock_count` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`storeroom_id` text NOT NULL,
	`category_id` text,
	`bin_prefix` text,
	`blind` integer DEFAULT false NOT NULL,
	`note` text,
	`status` text DEFAULT 'open' NOT NULL,
	`started_by` text NOT NULL,
	`closed_at` integer,
	`closed_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`storeroom_id`) REFERENCES `storeroom`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `category`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`started_by`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`closed_by`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_count_site_idx` ON `stock_count` (`site_id`);--> statement-breakpoint
CREATE INDEX `stock_count_storeroom_idx` ON `stock_count` (`storeroom_id`);--> statement-breakpoint
CREATE TABLE `stock_count_line` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`count_id` text NOT NULL,
	`part_id` text NOT NULL,
	`qty` real NOT NULL,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`count_id`) REFERENCES `stock_count`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_count_line_count_idx` ON `stock_count_line` (`count_id`,`at`);--> statement-breakpoint
CREATE INDEX `stock_count_line_part_idx` ON `stock_count_line` (`part_id`);--> statement-breakpoint
CREATE INDEX `stock_count_line_site_idx` ON `stock_count_line` (`site_id`);--> statement-breakpoint
ALTER TABLE `inventory_movement` ADD `count_id` text;