CREATE TABLE `request_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`site_id` text NOT NULL,
	`helped` integer NOT NULL,
	`note` text,
	`via` text NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`request_id`) REFERENCES `request`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `request_feedback_request_idx` ON `request_feedback` (`request_id`);--> statement-breakpoint
CREATE INDEX `request_feedback_wo_idx` ON `request_feedback` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `request_feedback_site_idx` ON `request_feedback` (`site_id`);--> statement-breakpoint
CREATE TABLE `survey_link` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`request_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`site_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`answered_at` integer,
	FOREIGN KEY (`request_id`) REFERENCES `request`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `survey_link_token_uq` ON `survey_link` (`token_hash`);--> statement-breakpoint
CREATE INDEX `survey_link_request_idx` ON `survey_link` (`request_id`);--> statement-breakpoint
ALTER TABLE `request` ADD `source_work_order_id` text REFERENCES work_order(id);