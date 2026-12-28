CREATE TABLE `payments_made` (
	`id` text PRIMARY KEY NOT NULL,
	`supplier_id` text NOT NULL,
	`currency_code` text NOT NULL,
	`amount` text NOT NULL,
	`applied_to_bill_id` text NOT NULL,
	`paid_at_utc` integer NOT NULL,
	`method` text,
	`reference` text,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`applied_to_bill_id`) REFERENCES `vendor_bills`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `payments_made_supplier_id_idx` ON `payments_made` (`supplier_id`);--> statement-breakpoint
CREATE INDEX `payments_made_applied_to_bill_id_idx` ON `payments_made` (`applied_to_bill_id`);--> statement-breakpoint
CREATE INDEX `payments_made_paid_at_utc_idx` ON `payments_made` (`paid_at_utc`);--> statement-breakpoint
CREATE TABLE `purchase_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`supplier_id` text NOT NULL,
	`currency_code` text NOT NULL,
	`fx_rate_locked_at` integer,
	`subtotal` text DEFAULT '0' NOT NULL,
	`total` text DEFAULT '0' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`issued_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "purchase_orders_status_check" CHECK("purchase_orders"."status" IN ('draft','sent','confirmed','billed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `purchase_orders_supplier_id_idx` ON `purchase_orders` (`supplier_id`);--> statement-breakpoint
CREATE INDEX `purchase_orders_status_idx` ON `purchase_orders` (`status`);--> statement-breakpoint
CREATE TABLE `vendor_bill_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`vendor_bill_id` text NOT NULL,
	`item_id` text NOT NULL,
	`qty` text NOT NULL,
	`unit_cost` text NOT NULL,
	`line_total` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`currency_code` text NOT NULL,
	`fx_rate_locked_at` integer,
	FOREIGN KEY (`vendor_bill_id`) REFERENCES `vendor_bills`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vendor_bill_lines_vendor_bill_id_idx` ON `vendor_bill_lines` (`vendor_bill_id`);--> statement-breakpoint
CREATE INDEX `vendor_bill_lines_item_id_idx` ON `vendor_bill_lines` (`item_id`);--> statement-breakpoint
CREATE TABLE `vendor_bills` (
	`id` text PRIMARY KEY NOT NULL,
	`supplier_id` text NOT NULL,
	`purchase_order_id` text,
	`currency_code` text NOT NULL,
	`fx_rate_locked_at` integer,
	`fx_rate_locked` text DEFAULT '1' NOT NULL,
	`subtotal` text DEFAULT '0' NOT NULL,
	`tax_amount` text DEFAULT '0' NOT NULL,
	`total` text DEFAULT '0' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`posted_at_utc` integer,
	`due_at_utc` integer,
	`deleted_at` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`purchase_order_id`) REFERENCES `purchase_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "vendor_bills_status_check" CHECK("vendor_bills"."status" IN ('draft','posted','paid','void'))
);
--> statement-breakpoint
CREATE INDEX `vendor_bills_supplier_id_idx` ON `vendor_bills` (`supplier_id`);--> statement-breakpoint
CREATE INDEX `vendor_bills_purchase_order_id_idx` ON `vendor_bills` (`purchase_order_id`);--> statement-breakpoint
CREATE INDEX `vendor_bills_status_idx` ON `vendor_bills` (`status`);--> statement-breakpoint
CREATE INDEX `vendor_bills_due_at_utc_idx` ON `vendor_bills` (`due_at_utc`);