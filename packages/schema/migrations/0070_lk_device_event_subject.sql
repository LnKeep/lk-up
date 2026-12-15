ALTER TABLE `lk_device_event` ADD `subject` text;--> statement-breakpoint
CREATE INDEX `lk_device_event_subject_idx` ON `lk_device_event` (`subject`);