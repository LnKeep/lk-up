CREATE TABLE `contractor_link` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`work_order_id` text NOT NULL,
	`site_id` text NOT NULL,
	`person_id` text NOT NULL,
	`vendor_id` text,
	`name` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_by` text,
	`revoked_at` integer,
	`last_used_at` integer,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendor`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contractor_link_token_uq` ON `contractor_link` (`token_hash`);--> statement-breakpoint
CREATE INDEX `contractor_link_wo_idx` ON `contractor_link` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `contractor_link_person_idx` ON `contractor_link` (`person_id`);--> statement-breakpoint
CREATE TABLE `signer_key` (
	`node_id` text PRIMARY KEY NOT NULL,
	`private_key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `node`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `person` ADD `kind` text;--> statement-breakpoint
ALTER TABLE `person` ADD `contractor_site_id` text REFERENCES site(id);