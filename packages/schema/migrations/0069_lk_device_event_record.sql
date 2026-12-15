ALTER TABLE `lk_device_event` ADD `record_id` text;--> statement-breakpoint
CREATE INDEX `lk_device_event_record_idx` ON `lk_device_event` (`link_id`,`record_id`);