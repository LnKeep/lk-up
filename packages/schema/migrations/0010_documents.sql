CREATE TABLE `document` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`kind` text DEFAULT 'manual' NOT NULL,
	`access_class` text DEFAULT 'general' NOT NULL,
	`current_revision_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`current_revision_id`) REFERENCES `document_revision`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `document_site_idx` ON `document` (`site_id`);--> statement-breakpoint
CREATE TABLE `document_link` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`document_id` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`pinned` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`document_id`) REFERENCES `document`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `document_link_document_idx` ON `document_link` (`document_id`);--> statement-breakpoint
CREATE INDEX `document_link_entity_idx` ON `document_link` (`entity`,`entity_id`);--> statement-breakpoint
CREATE TABLE `document_revision` (
	`id` text PRIMARY KEY NOT NULL,
	`document_id` text NOT NULL,
	`blob_sha` text NOT NULL,
	`file_name` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`label` text,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`document_id`) REFERENCES `document`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `document_revision_document_idx` ON `document_revision` (`document_id`,`at`);--> statement-breakpoint
CREATE INDEX `document_revision_blob_idx` ON `document_revision` (`blob_sha`);