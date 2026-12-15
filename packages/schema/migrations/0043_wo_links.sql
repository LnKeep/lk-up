CREATE TABLE `wo_link` (
	`id` text PRIMARY KEY NOT NULL,
	`from_id` text NOT NULL,
	`to_id` text NOT NULL,
	`kind` text NOT NULL,
	`site_id` text NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`from_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `wo_link_from_idx` ON `wo_link` (`from_id`);--> statement-breakpoint
CREATE INDEX `wo_link_to_idx` ON `wo_link` (`to_id`);--> statement-breakpoint
CREATE INDEX `wo_link_site_idx` ON `wo_link` (`site_id`);