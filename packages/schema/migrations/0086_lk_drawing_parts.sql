CREATE TABLE `lk_drawing_part_hidden` (
	`asset_id` text NOT NULL,
	`part_key` text NOT NULL,
	`hidden_by` text NOT NULL,
	`hidden_at` integer NOT NULL,
	PRIMARY KEY(`asset_id`, `part_key`),
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `lk_device_link` ADD `drawing_parts_json` text;--> statement-breakpoint
ALTER TABLE `lk_device_link` ADD `drawing_parts_at` integer;