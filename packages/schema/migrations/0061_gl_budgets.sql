CREATE TABLE `budget` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`year` integer NOT NULL,
	`gl_code_id` text,
	`amount` real NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gl_code_id`) REFERENCES `gl_code`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `budget_site_year_idx` ON `budget` (`site_id`,`year`);--> statement-breakpoint
CREATE INDEX `budget_gl_code_idx` ON `budget` (`gl_code_id`);--> statement-breakpoint
CREATE TABLE `gl_code` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `gl_code_site_idx` ON `gl_code` (`site_id`);--> statement-breakpoint
ALTER TABLE `category` ADD `gl_code_id` text REFERENCES gl_code(id);--> statement-breakpoint
ALTER TABLE `additional_cost` ADD `gl_code_id` text REFERENCES gl_code(id);--> statement-breakpoint
ALTER TABLE `purchase_order_line` ADD `gl_code_id` text REFERENCES gl_code(id);