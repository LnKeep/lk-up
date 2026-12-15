CREATE TABLE `work_order_template` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`name` text NOT NULL,
	`title` text,
	`description` text,
	`type` text,
	`priority` text,
	`category_id` text,
	`procedure_id` text,
	`estimate_min` integer,
	`team_id` text,
	`asset_id` text,
	`custom_values` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `category`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`procedure_id`) REFERENCES `procedure`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`team_id`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `work_order_template_site_idx` ON `work_order_template` (`site_id`);--> statement-breakpoint
ALTER TABLE `work_order` ADD `template_id` text REFERENCES work_order_template(id);--> statement-breakpoint
CREATE INDEX `work_order_template_idx` ON `work_order` (`template_id`);