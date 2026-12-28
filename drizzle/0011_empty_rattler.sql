CREATE TABLE `attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`file_name` text NOT NULL,
	`stored_name` text NOT NULL,
	`mime` text,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `attachments_entity_entity_id_idx` ON `attachments` (`entity`,`entity_id`);--> statement-breakpoint
CREATE TABLE `purchase_debit_note_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`debit_note_id` text NOT NULL,
	`item_id` text,
	`description` text DEFAULT '' NOT NULL,
	`qty` text NOT NULL,
	`unit_cost` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`line_subtotal` text NOT NULL,
	`line_tax` text DEFAULT '0' NOT NULL,
	`restock` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`debit_note_id`) REFERENCES `purchase_debit_notes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `purchase_debit_note_lines_debit_note_id_idx` ON `purchase_debit_note_lines` (`debit_note_id`);--> statement-breakpoint
CREATE TABLE `purchase_debit_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`supplier_id` text NOT NULL,
	`bill_id` text,
	`currency_code` text NOT NULL,
	`fx_rate_locked` text DEFAULT '1' NOT NULL,
	`subtotal` text DEFAULT '0' NOT NULL,
	`tax_amount` text DEFAULT '0' NOT NULL,
	`total` text DEFAULT '0' NOT NULL,
	`total_base` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`reason` text,
	`issued_at_utc` integer,
	`posted_at_utc` integer,
	`voided_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bill_id`) REFERENCES `vendor_bills`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "purchase_debit_notes_status_check" CHECK("purchase_debit_notes"."status" IN ('draft','posted','void'))
);
--> statement-breakpoint
CREATE INDEX `purchase_debit_notes_supplier_id_idx` ON `purchase_debit_notes` (`supplier_id`);--> statement-breakpoint
CREATE INDEX `purchase_debit_notes_bill_id_idx` ON `purchase_debit_notes` (`bill_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_debit_notes_document_number_unique` ON `purchase_debit_notes` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
CREATE TABLE `recurring_invoices` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`currency_code` text NOT NULL,
	`lines_json` text DEFAULT '[]' NOT NULL,
	`interval` text DEFAULT 'monthly' NOT NULL,
	`next_run_date` text NOT NULL,
	`end_date` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`last_invoice_id` text,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "recurring_invoices_interval_check" CHECK("recurring_invoices"."interval" IN ('weekly','monthly'))
);
--> statement-breakpoint
CREATE INDEX `recurring_invoices_active_next_run_idx` ON `recurring_invoices` (`is_active`,`next_run_date`);--> statement-breakpoint
CREATE TABLE `sales_credit_note_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`credit_note_id` text NOT NULL,
	`item_id` text,
	`description` text DEFAULT '' NOT NULL,
	`qty` text NOT NULL,
	`unit_price` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`line_subtotal` text NOT NULL,
	`line_tax` text DEFAULT '0' NOT NULL,
	`restock` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`credit_note_id`) REFERENCES `sales_credit_notes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sales_credit_note_lines_credit_note_id_idx` ON `sales_credit_note_lines` (`credit_note_id`);--> statement-breakpoint
CREATE TABLE `sales_credit_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`customer_id` text NOT NULL,
	`invoice_id` text,
	`currency_code` text NOT NULL,
	`fx_rate_locked` text DEFAULT '1' NOT NULL,
	`subtotal` text DEFAULT '0' NOT NULL,
	`tax_amount` text DEFAULT '0' NOT NULL,
	`total` text DEFAULT '0' NOT NULL,
	`total_base` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`reason` text,
	`issued_at_utc` integer,
	`posted_at_utc` integer,
	`voided_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_credit_notes_status_check" CHECK("sales_credit_notes"."status" IN ('draft','posted','void'))
);
--> statement-breakpoint
CREATE INDEX `sales_credit_notes_customer_id_idx` ON `sales_credit_notes` (`customer_id`);--> statement-breakpoint
CREATE INDEX `sales_credit_notes_invoice_id_idx` ON `sales_credit_notes` (`invoice_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `sales_credit_notes_document_number_unique` ON `sales_credit_notes` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
CREATE TABLE `stock_adjustment_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`adjustment_id` text NOT NULL,
	`item_id` text NOT NULL,
	`system_qty` text DEFAULT '0' NOT NULL,
	`counted_qty` text DEFAULT '0' NOT NULL,
	`diff_qty` text DEFAULT '0' NOT NULL,
	`unit_cost` text DEFAULT '0' NOT NULL,
	FOREIGN KEY (`adjustment_id`) REFERENCES `stock_adjustments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_adjustment_lines_adjustment_id_idx` ON `stock_adjustment_lines` (`adjustment_id`);--> statement-breakpoint
CREATE TABLE `stock_adjustments` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`warehouse_id` text NOT NULL,
	`kind` text DEFAULT 'adjustment' NOT NULL,
	`reason` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`posted_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stock_adjustments_kind_check" CHECK("stock_adjustments"."kind" IN ('adjustment','opname')),
	CONSTRAINT "stock_adjustments_status_check" CHECK("stock_adjustments"."status" IN ('draft','posted'))
);
--> statement-breakpoint
CREATE INDEX `stock_adjustments_status_idx` ON `stock_adjustments` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `stock_adjustments_document_number_unique` ON `stock_adjustments` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
CREATE TABLE `stock_transfer_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`transfer_id` text NOT NULL,
	`item_id` text NOT NULL,
	`qty` text NOT NULL,
	FOREIGN KEY (`transfer_id`) REFERENCES `stock_transfers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_transfer_lines_transfer_id_idx` ON `stock_transfer_lines` (`transfer_id`);--> statement-breakpoint
CREATE TABLE `stock_transfers` (
	`id` text PRIMARY KEY NOT NULL,
	`document_number` text,
	`from_warehouse_id` text NOT NULL,
	`to_warehouse_id` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`note` text,
	`posted_at_utc` integer,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`from_warehouse_id`) REFERENCES `warehouses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_warehouse_id`) REFERENCES `warehouses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stock_transfers_status_check" CHECK("stock_transfers"."status" IN ('draft','posted'))
);
--> statement-breakpoint
CREATE INDEX `stock_transfers_status_idx` ON `stock_transfers` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `stock_transfers_document_number_unique` ON `stock_transfers` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
ALTER TABLE `customers` ADD `payment_terms_days` integer;--> statement-breakpoint
ALTER TABLE `items` ADD `sell_price` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `items` ADD `min_qty` text;--> statement-breakpoint
ALTER TABLE `payments_made` ADD `cash_account_code` text;--> statement-breakpoint
ALTER TABLE `payments_received` ADD `cash_account_code` text;--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `issued_at_utc` integer;--> statement-breakpoint
ALTER TABLE `suppliers` ADD `payment_terms_days` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `display_name` text;--> statement-breakpoint
ALTER TABLE `users` ADD `is_active` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `vendor_bills` ADD `issued_at_utc` integer;--> statement-breakpoint
-- Custom SQL (not generated): backfill the document date for existing
-- invoices/bills from the posting moment, falling back to creation time.
UPDATE `sales_invoices` SET `issued_at_utc` = coalesce(`posted_at_utc`, `created_at`) WHERE `issued_at_utc` IS NULL;--> statement-breakpoint
UPDATE `vendor_bills` SET `issued_at_utc` = coalesce(`posted_at_utc`, `created_at`) WHERE `issued_at_utc` IS NULL;
