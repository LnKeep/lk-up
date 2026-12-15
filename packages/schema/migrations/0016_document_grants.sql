CREATE TABLE `document_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`document_id` text NOT NULL,
	`person_id` text NOT NULL,
	`granted_by` text NOT NULL,
	`granted_at` integer NOT NULL,
	`revoked_by` text,
	`revoked_at` integer,
	FOREIGN KEY (`document_id`) REFERENCES `document`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `document_grant_live_uq` ON `document_grant` (`document_id`,`person_id`) WHERE "document_grant"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX `document_grant_person_idx` ON `document_grant` (`person_id`);