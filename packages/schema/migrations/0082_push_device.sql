CREATE TABLE `push_device` (
	`device_node_id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`session_id` text NOT NULL,
	`platform` text NOT NULL,
	`environment` text,
	`token` text NOT NULL,
	`registered_at` integer NOT NULL,
	`last_ok_at` integer,
	`failures` integer DEFAULT 0 NOT NULL,
	`last_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_device_token_uq` ON `push_device` (`token`);--> statement-breakpoint
CREATE INDEX `push_device_person_idx` ON `push_device` (`person_id`);