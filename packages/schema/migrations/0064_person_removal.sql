DROP INDEX `membership_person_site_uq`;--> statement-breakpoint
CREATE UNIQUE INDEX `membership_person_site_live_uq` ON `membership` (`person_id`,`site_id`) WHERE "membership"."deleted_at" IS NULL;--> statement-breakpoint
ALTER TABLE `invite` ADD `created_by` text;