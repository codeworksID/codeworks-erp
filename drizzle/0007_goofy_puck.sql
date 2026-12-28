CREATE TABLE `payments_received` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`currency_code` text NOT NULL,
	`amount` text NOT NULL,
	`applied_to_invoice_id` text NOT NULL,
	`paid_at_utc` integer NOT NULL,
	`method` text,
	`reference` text,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`applied_to_invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `payments_received_customer_id_idx` ON `payments_received` (`customer_id`);--> statement-breakpoint
CREATE INDEX `payments_received_applied_to_invoice_id_idx` ON `payments_received` (`applied_to_invoice_id`);--> statement-breakpoint
CREATE INDEX `payments_received_paid_at_utc_idx` ON `payments_received` (`paid_at_utc`);--> statement-breakpoint
CREATE TABLE `sales_invoice_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`sales_invoice_id` text NOT NULL,
	`item_id` text NOT NULL,
	`qty` text NOT NULL,
	`unit_price` text NOT NULL,
	`line_total` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`currency_code` text NOT NULL,
	`fx_rate_locked_at` integer,
	FOREIGN KEY (`sales_invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sales_invoice_lines_sales_invoice_id_idx` ON `sales_invoice_lines` (`sales_invoice_id`);--> statement-breakpoint
CREATE INDEX `sales_invoice_lines_item_id_idx` ON `sales_invoice_lines` (`item_id`);--> statement-breakpoint
CREATE TABLE `sales_invoices` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`sales_order_id` text,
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
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`sales_order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_invoices_status_check" CHECK("sales_invoices"."status" IN ('draft','posted','paid','void'))
);
--> statement-breakpoint
CREATE INDEX `sales_invoices_customer_id_idx` ON `sales_invoices` (`customer_id`);--> statement-breakpoint
CREATE INDEX `sales_invoices_sales_order_id_idx` ON `sales_invoices` (`sales_order_id`);--> statement-breakpoint
CREATE INDEX `sales_invoices_status_idx` ON `sales_invoices` (`status`);--> statement-breakpoint
CREATE INDEX `sales_invoices_due_at_utc_idx` ON `sales_invoices` (`due_at_utc`);--> statement-breakpoint
CREATE TABLE `sales_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`currency_code` text NOT NULL,
	`fx_rate_locked_at` integer,
	`subtotal` text DEFAULT '0' NOT NULL,
	`total` text DEFAULT '0' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`issued_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_orders_status_check" CHECK("sales_orders"."status" IN ('draft','confirmed','invoiced','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `sales_orders_customer_id_idx` ON `sales_orders` (`customer_id`);--> statement-breakpoint
CREATE INDEX `sales_orders_status_idx` ON `sales_orders` (`status`);--> statement-breakpoint
CREATE TABLE `sales_quotes` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`currency_code` text NOT NULL,
	`fx_rate_locked_at` integer,
	`subtotal` text DEFAULT '0' NOT NULL,
	`total` text DEFAULT '0' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`issued_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_quotes_status_check" CHECK("sales_quotes"."status" IN ('draft','sent','accepted','rejected','invoiced'))
);
--> statement-breakpoint
CREATE INDEX `sales_quotes_customer_id_idx` ON `sales_quotes` (`customer_id`);--> statement-breakpoint
CREATE INDEX `sales_quotes_status_idx` ON `sales_quotes` (`status`);