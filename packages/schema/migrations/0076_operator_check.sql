CREATE TABLE `inspection` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`procedure_id` text,
	`title` text NOT NULL,
	`version` integer NOT NULL,
	`answers` text NOT NULL,
	`by_name` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `inspection_asset_idx` ON `inspection` (`asset_id`,`at`);--> statement-breakpoint
CREATE INDEX `inspection_site_idx` ON `inspection` (`site_id`,`at`);--> statement-breakpoint
ALTER TABLE `asset` ADD `check_procedure_id` text;--> statement-breakpoint
ALTER TABLE `procedure` ADD `operator_check` integer DEFAULT false NOT NULL;