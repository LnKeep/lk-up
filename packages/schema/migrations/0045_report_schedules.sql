CREATE TABLE `report_schedule` (
	`id` text PRIMARY KEY NOT NULL,
	`report_id` text NOT NULL,
	`frequency` text NOT NULL,
	`weekday` integer,
	`month_day` integer,
	`minute` integer NOT NULL,
	`timezone` text NOT NULL,
	`recipients` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`report_id`) REFERENCES `saved_report`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `report_schedule_report_idx` ON `report_schedule` (`report_id`);--> statement-breakpoint
CREATE TABLE `report_sending` (
	`id` text PRIMARY KEY NOT NULL,
	`schedule_id` text NOT NULL,
	`due_at` integer NOT NULL,
	`sent_at` integer NOT NULL,
	`recipients` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `report_sending_schedule_idx` ON `report_sending` (`schedule_id`);