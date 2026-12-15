CREATE TABLE `vendor` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text,
	`name` text NOT NULL,
	`contact` text,
	`phone` text,
	`email` text,
	`website` text,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vendor_site_idx` ON `vendor` (`site_id`);--> statement-breakpoint
ALTER TABLE `asset` ADD `vendor_id` text REFERENCES vendor(id);--> statement-breakpoint
ALTER TABLE `asset` ADD `warranty_until` integer;--> statement-breakpoint
ALTER TABLE `asset` ADD `service_contract` text;--> statement-breakpoint
CREATE INDEX `asset_vendor_idx` ON `asset` (`vendor_id`);--> statement-breakpoint
ALTER TABLE `part` ADD `vendor_id` text REFERENCES vendor(id);--> statement-breakpoint
CREATE INDEX `part_vendor_idx` ON `part` (`vendor_id`);