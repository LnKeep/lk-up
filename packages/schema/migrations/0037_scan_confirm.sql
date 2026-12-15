CREATE TABLE `scan_confirmation` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`moment` text NOT NULL,
	`manual` integer DEFAULT false NOT NULL,
	`reason` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `scan_confirmation_wo_idx` ON `scan_confirmation` (`work_order_id`,`at`);--> statement-breakpoint
CREATE INDEX `scan_confirmation_site_idx` ON `scan_confirmation` (`site_id`);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `require_scan` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `work_order` ADD `require_scan` text DEFAULT 'none' NOT NULL;