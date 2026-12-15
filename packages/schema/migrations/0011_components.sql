CREATE TABLE `component_instance` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`serial` text NOT NULL,
	`name` text NOT NULL,
	`part_id` text,
	`manufacturer` text,
	`model` text,
	`status` text DEFAULT 'spare' NOT NULL,
	`position_id` text,
	`installed_at` integer,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`position_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `component_instance_site_idx` ON `component_instance` (`site_id`);--> statement-breakpoint
CREATE INDEX `component_instance_position_idx` ON `component_instance` (`position_id`);--> statement-breakpoint
CREATE INDEX `component_instance_part_idx` ON `component_instance` (`part_id`);--> statement-breakpoint
CREATE TABLE `installation_record` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`position_id` text NOT NULL,
	`action` text NOT NULL,
	`work_order_id` text,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instance_id`) REFERENCES `component_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`position_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `installation_record_instance_idx` ON `installation_record` (`instance_id`,`at`);--> statement-breakpoint
CREATE INDEX `installation_record_position_idx` ON `installation_record` (`position_id`,`at`);--> statement-breakpoint
CREATE INDEX `installation_record_site_idx` ON `installation_record` (`site_id`);