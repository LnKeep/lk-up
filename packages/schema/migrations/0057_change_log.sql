CREATE TABLE `change_log` (
	`id` integer PRIMARY KEY NOT NULL,
	`epoch_id` text NOT NULL,
	`server_seq` integer NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`root_entity` text NOT NULL,
	`root_id` text NOT NULL,
	`root2_entity` text,
	`root2_id` text,
	`site_id` text,
	`actor_id` text NOT NULL,
	`node_id` text NOT NULL,
	`node_kind` text NOT NULL,
	`at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`kind` text NOT NULL,
	`fields` text,
	`reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `change_log_epoch_seq_uq` ON `change_log` (`epoch_id`,`server_seq`);--> statement-breakpoint
CREATE INDEX `change_log_root_idx` ON `change_log` (`root_entity`,`root_id`,`id`);--> statement-breakpoint
CREATE INDEX `change_log_root2_idx` ON `change_log` (`root2_entity`,`root2_id`,`id`) WHERE "change_log"."root2_id" IS NOT NULL;