ALTER TABLE `asset_template` ADD `vendor_id` text REFERENCES vendor(id);--> statement-breakpoint
ALTER TABLE `work_order_template` ADD `require_scan` text;