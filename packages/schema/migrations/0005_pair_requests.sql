CREATE TABLE `pair_request` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`public_key` text NOT NULL,
	`kind` text NOT NULL,
	`label` text,
	`name` text NOT NULL,
	`note` text,
	`ip` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	`person_id` text,
	`decided_by` text,
	`decided_at` integer,
	`poll_hash` text NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pair_request_poll_uq` ON `pair_request` (`poll_hash`);--> statement-breakpoint
CREATE INDEX `pair_request_status_idx` ON `pair_request` (`status`);--> statement-breakpoint
CREATE INDEX `pair_request_key_idx` ON `pair_request` (`public_key`);