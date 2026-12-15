CREATE TABLE `category` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`applies_to` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text
);
--> statement-breakpoint
CREATE TABLE `downtime_event` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`reason` text DEFAULT 'breakdown' NOT NULL,
	`note` text,
	`request_id` text,
	`work_order_id` text,
	`reported_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`request_id`) REFERENCES `request`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reported_by`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `downtime_event_site_idx` ON `downtime_event` (`site_id`);--> statement-breakpoint
CREATE INDEX `downtime_event_asset_idx` ON `downtime_event` (`asset_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `downtime_event_work_order_idx` ON `downtime_event` (`work_order_id`);--> statement-breakpoint
ALTER TABLE `asset` ADD `category_id` text REFERENCES category(id);--> statement-breakpoint
CREATE INDEX `asset_category_idx` ON `asset` (`category_id`);--> statement-breakpoint
ALTER TABLE `work_order` ADD `category_id` text REFERENCES category(id);--> statement-breakpoint
CREATE INDEX `work_order_category_idx` ON `work_order` (`category_id`);