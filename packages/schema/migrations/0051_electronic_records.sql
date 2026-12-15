CREATE TABLE `signature_proof` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`person_id` text NOT NULL,
	`item_id` text NOT NULL,
	`asset_id` text,
	`meaning` text NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `signature_proof_wo_idx` ON `signature_proof` (`work_order_id`,`at`);--> statement-breakpoint
CREATE INDEX `signature_proof_site_idx` ON `signature_proof` (`site_id`);--> statement-breakpoint
ALTER TABLE `checklist_result` ADD `proof_id` text;