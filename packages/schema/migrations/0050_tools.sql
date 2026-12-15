CREATE TABLE `tool` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`loan_hours` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tool_site_idx` ON `tool` (`site_id`);--> statement-breakpoint
CREATE INDEX `tool_asset_idx` ON `tool` (`asset_id`);--> statement-breakpoint
CREATE TABLE `tool_checkin` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`checkout_id` text NOT NULL,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`checkout_id`) REFERENCES `tool_checkout`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tool_checkin_checkout_idx` ON `tool_checkin` (`checkout_id`);--> statement-breakpoint
CREATE INDEX `tool_checkin_asset_idx` ON `tool_checkin` (`asset_id`,`at`);--> statement-breakpoint
CREATE INDEX `tool_checkin_site_idx` ON `tool_checkin` (`site_id`);--> statement-breakpoint
CREATE TABLE `tool_checkout` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`person_id` text NOT NULL,
	`work_order_id` text,
	`due_back_at` integer,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tool_checkout_asset_idx` ON `tool_checkout` (`asset_id`,`at`);--> statement-breakpoint
CREATE INDEX `tool_checkout_site_idx` ON `tool_checkout` (`site_id`);--> statement-breakpoint
CREATE INDEX `tool_checkout_person_idx` ON `tool_checkout` (`person_id`);