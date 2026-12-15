CREATE TABLE `vendor_document` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`vendor_id` text NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`title` text NOT NULL,
	`valid_until` text,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendor`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vendor_document_vendor_idx` ON `vendor_document` (`vendor_id`);--> statement-breakpoint
CREATE INDEX `vendor_document_site_idx` ON `vendor_document` (`site_id`);--> statement-breakpoint
CREATE TABLE `vendor_part` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`part_id` text NOT NULL,
	`vendor_id` text NOT NULL,
	`vendor_part_no` text,
	`unit_price` real,
	`lead_time_days` integer,
	`min_order_qty` real,
	`preferred` integer DEFAULT false NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendor`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vendor_part_part_idx` ON `vendor_part` (`part_id`);--> statement-breakpoint
CREATE INDEX `vendor_part_vendor_idx` ON `vendor_part` (`vendor_id`);--> statement-breakpoint
CREATE INDEX `vendor_part_site_idx` ON `vendor_part` (`site_id`);