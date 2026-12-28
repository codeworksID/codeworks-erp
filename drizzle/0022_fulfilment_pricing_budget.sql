CREATE TABLE `budget_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`budget_id` text NOT NULL,
	`account_id` text NOT NULL,
	`month` integer NOT NULL,
	`amount` text NOT NULL,
	FOREIGN KEY (`budget_id`) REFERENCES `budgets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "budget_lines_month_check" CHECK("budget_lines"."month" BETWEEN 1 AND 12)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `budget_lines_unique` ON `budget_lines` (`budget_id`,`account_id`,`month`);--> statement-breakpoint
CREATE TABLE `budgets` (
	`id` text PRIMARY KEY NOT NULL,
	`year` integer NOT NULL,
	`name` text NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `budgets_year_name_unique` ON `budgets` (`year`,`name`);--> statement-breakpoint
CREATE TABLE `commission_payouts` (
	`id` text PRIMARY KEY NOT NULL,
	`salesperson_id` text NOT NULL,
	`paid_at_utc` integer NOT NULL,
	`amount` text NOT NULL,
	`cash_account_code` text NOT NULL,
	`note` text,
	`voided_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`salesperson_id`) REFERENCES `salespeople`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `commission_payouts_salesperson_idx` ON `commission_payouts` (`salesperson_id`);--> statement-breakpoint
CREATE TABLE `delivery_order_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`delivery_order_id` text NOT NULL,
	`item_id` text NOT NULL,
	`sales_order_line_id` text,
	`qty` text NOT NULL,
	`unit_cost` text DEFAULT '0' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`delivery_order_id`) REFERENCES `delivery_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `delivery_order_lines_doc_idx` ON `delivery_order_lines` (`delivery_order_id`);--> statement-breakpoint
CREATE TABLE `delivery_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`customer_id` text NOT NULL,
	`sales_order_id` text,
	`warehouse_id` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`issued_at_utc` integer NOT NULL,
	`ship_to` text,
	`driver` text,
	`vehicle` text,
	`note` text,
	`invoice_id` text,
	`shipped_at_utc` integer,
	`voided_at_utc` integer,
	`deleted_at` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "delivery_orders_status_check" CHECK("delivery_orders"."status" IN ('draft','shipped','invoiced','void'))
);
--> statement-breakpoint
CREATE INDEX `delivery_orders_customer_idx` ON `delivery_orders` (`customer_id`);--> statement-breakpoint
CREATE INDEX `delivery_orders_sales_order_idx` ON `delivery_orders` (`sales_order_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_orders_number_unique` ON `delivery_orders` (`document_number`);--> statement-breakpoint
CREATE TABLE `goods_receipt_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`goods_receipt_id` text NOT NULL,
	`item_id` text NOT NULL,
	`purchase_order_line_id` text,
	`qty` text NOT NULL,
	`unit_cost` text DEFAULT '0' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`goods_receipt_id`) REFERENCES `goods_receipts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `goods_receipt_lines_doc_idx` ON `goods_receipt_lines` (`goods_receipt_id`);--> statement-breakpoint
CREATE TABLE `goods_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`supplier_id` text NOT NULL,
	`purchase_order_id` text NOT NULL,
	`warehouse_id` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`issued_at_utc` integer NOT NULL,
	`supplier_ref` text,
	`note` text,
	`bill_id` text,
	`received_at_utc` integer,
	`voided_at_utc` integer,
	`deleted_at` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "goods_receipts_status_check" CHECK("goods_receipts"."status" IN ('draft','received','billed','void'))
);
--> statement-breakpoint
CREATE INDEX `goods_receipts_supplier_idx` ON `goods_receipts` (`supplier_id`);--> statement-breakpoint
CREATE INDEX `goods_receipts_po_idx` ON `goods_receipts` (`purchase_order_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `goods_receipts_number_unique` ON `goods_receipts` (`document_number`);--> statement-breakpoint
CREATE TABLE `price_list_items` (
	`id` text PRIMARY KEY NOT NULL,
	`price_list_id` text NOT NULL,
	`item_id` text NOT NULL,
	`min_qty` text DEFAULT '1' NOT NULL,
	`price` text NOT NULL,
	FOREIGN KEY (`price_list_id`) REFERENCES `price_lists`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `price_list_items_unique` ON `price_list_items` (`price_list_id`,`item_id`,`min_qty`);--> statement-breakpoint
CREATE TABLE `price_lists` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`note` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `price_lists_name_unique` ON `price_lists` (`name`);--> statement-breakpoint
CREATE TABLE `purchase_request_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`purchase_request_id` text NOT NULL,
	`item_id` text NOT NULL,
	`qty` text NOT NULL,
	`est_unit_cost` text DEFAULT '0' NOT NULL,
	`note` text,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`purchase_request_id`) REFERENCES `purchase_requests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `purchase_request_lines_doc_idx` ON `purchase_request_lines` (`purchase_request_id`);--> statement-breakpoint
CREATE TABLE `purchase_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`requested_by_user_id` text,
	`needed_by_utc` integer,
	`note` text,
	`estimated_total` text DEFAULT '0' NOT NULL,
	`decided_by_user_id` text,
	`decided_at_utc` integer,
	`decision_note` text,
	`purchase_order_id` text,
	`deleted_at` integer,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	CONSTRAINT "purchase_requests_status_check" CHECK("purchase_requests"."status" IN ('draft','submitted','approved','rejected','ordered','cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_requests_number_unique` ON `purchase_requests` (`document_number`);--> statement-breakpoint
CREATE TABLE `salespeople` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`phone` text,
	`commission_rate` text DEFAULT '0' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `customers` ADD `price_list_id` text;--> statement-breakpoint
ALTER TABLE `customers` ADD `salesperson_id` text;--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `delivery_order_id` text;--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `salesperson_id` text;--> statement-breakpoint
ALTER TABLE `vendor_bills` ADD `goods_receipt_id` text;