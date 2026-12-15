CREATE TABLE `request` (
	`id` text PRIMARY KEY NOT NULL,
	`number` text,
	`site_id` text NOT NULL,
	`asset_id` text,
	`location_id` text,
	`title` text NOT NULL,
	`description` text,
	`priority` text DEFAULT 'medium' NOT NULL,
	`status` text DEFAULT 'new' NOT NULL,
	`reporter_id` text,
	`reporter_name` text,
	`reporter_contact` text,
	`work_order_id` text,
	`merged_into_id` text,
	`reject_reason` text,
	`triaged_by` text,
	`triaged_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`location_id`) REFERENCES `location`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reporter_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`merged_into_id`) REFERENCES `request`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `request_number_uq` ON `request` (`number`);--> statement-breakpoint
CREATE INDEX `request_site_status_idx` ON `request` (`site_id`,`status`);--> statement-breakpoint
CREATE INDEX `request_reporter_idx` ON `request` (`reporter_id`);--> statement-breakpoint
CREATE INDEX `request_asset_idx` ON `request` (`asset_id`);--> statement-breakpoint
CREATE INDEX `request_work_order_idx` ON `request` (`work_order_id`);