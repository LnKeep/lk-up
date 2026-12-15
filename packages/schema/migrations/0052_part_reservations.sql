CREATE TABLE `part_reservation` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`part_id` text NOT NULL,
	`storeroom_id` text NOT NULL,
	`qty` real NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`storeroom_id`) REFERENCES `storeroom`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `part_reservation_wo_idx` ON `part_reservation` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `part_reservation_part_idx` ON `part_reservation` (`part_id`,`storeroom_id`);--> statement-breakpoint
CREATE INDEX `part_reservation_site_idx` ON `part_reservation` (`site_id`);