ALTER TABLE `pm_schedule` ADD `meter_id` text REFERENCES meter(id);--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `meter_interval` real;--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `meter_due` real;--> statement-breakpoint
ALTER TABLE `pm_schedule` ADD `meter_lead` real DEFAULT 0 NOT NULL;