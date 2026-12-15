CREATE TABLE `lk_device_stop_context` (
	`downtime_id` text PRIMARY KEY NOT NULL,
	`link_id` text NOT NULL,
	`event_id` text NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`request_id` text,
	`code` text NOT NULL,
	`message` text NOT NULL,
	`upstream` text,
	`downstream` text,
	`candidates_json` text NOT NULL,
	`check_first` text,
	`summary` text,
	`received_at` integer NOT NULL,
	FOREIGN KEY (`link_id`) REFERENCES `lk_device_link`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `lk_device_stop_context_request_idx` ON `lk_device_stop_context` (`request_id`);