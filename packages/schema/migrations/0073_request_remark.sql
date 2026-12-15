ALTER TABLE `request` ADD `kind` text DEFAULT 'request' NOT NULL;--> statement-breakpoint
ALTER TABLE `request` ADD `floor_only` integer DEFAULT false NOT NULL;