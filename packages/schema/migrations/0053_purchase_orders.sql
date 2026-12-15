CREATE TABLE `po_approval` (
	`id` text PRIMARY KEY NOT NULL,
	`purchase_order_id` text NOT NULL,
	`site_id` text NOT NULL,
	`decision` text NOT NULL,
	`amount` real,
	`note` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`retracts` text,
	`_extra` text,
	FOREIGN KEY (`purchase_order_id`) REFERENCES `purchase_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `po_approval_po_idx` ON `po_approval` (`purchase_order_id`,`at`);--> statement-breakpoint
CREATE INDEX `po_approval_site_idx` ON `po_approval` (`site_id`);--> statement-breakpoint
CREATE TABLE `purchase_order` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`vendor_id` text NOT NULL,
	`number` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`expected_on` text,
	`note` text,
	`sent_at` integer,
	`auto` integer DEFAULT false NOT NULL,
	`invoice_no` text,
	`invoice_amount` real,
	`invoice_date` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendor`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_order_number_uq` ON `purchase_order` (`number`);--> statement-breakpoint
CREATE INDEX `purchase_order_site_idx` ON `purchase_order` (`site_id`,`status`);--> statement-breakpoint
CREATE INDEX `purchase_order_vendor_idx` ON `purchase_order` (`vendor_id`);--> statement-breakpoint
CREATE TABLE `purchase_order_line` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`purchase_order_id` text NOT NULL,
	`part_id` text NOT NULL,
	`storeroom_id` text NOT NULL,
	`qty` real NOT NULL,
	`unit_price` real,
	`vendor_part_no` text,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_by` text,
	`_clocks` text DEFAULT '{}' NOT NULL,
	`_extra` text,
	FOREIGN KEY (`site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`purchase_order_id`) REFERENCES `purchase_order`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`storeroom_id`) REFERENCES `storeroom`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `purchase_order_line_po_idx` ON `purchase_order_line` (`purchase_order_id`);--> statement-breakpoint
CREATE INDEX `purchase_order_line_part_idx` ON `purchase_order_line` (`part_id`);--> statement-breakpoint
CREATE INDEX `purchase_order_line_site_idx` ON `purchase_order_line` (`site_id`);--> statement-breakpoint
ALTER TABLE `inventory_movement` ADD `po_line_id` text REFERENCES purchase_order_line(id);--> statement-breakpoint
ALTER TABLE `inventory_movement` ADD `over_receipt` integer;