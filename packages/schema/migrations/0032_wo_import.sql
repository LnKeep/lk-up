ALTER TABLE `work_order` ADD `external_ref` text;--> statement-breakpoint
ALTER TABLE `work_order` ADD `reported_at` integer;--> statement-breakpoint
ALTER TABLE `work_order` ADD `import_file` text;--> statement-breakpoint
CREATE INDEX `work_order_external_ref_idx` ON `work_order` (`site_id`,`external_ref`);