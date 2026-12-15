CREATE TABLE `log_floor` (
	`epoch_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`states` text NOT NULL,
	`counters` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `node` ADD `forgotten_at` integer;--> statement-breakpoint
ALTER TABLE `node` ADD `last_unsynced` integer;