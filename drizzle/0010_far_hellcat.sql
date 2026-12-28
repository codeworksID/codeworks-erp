CREATE TABLE `purchase_order_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`purchase_order_id` text NOT NULL,
	`item_id` text,
	`description` text DEFAULT '' NOT NULL,
	`qty` text NOT NULL,
	`unit_price` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`line_total` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`purchase_order_id`) REFERENCES `purchase_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `purchase_order_lines_purchase_order_id_idx` ON `purchase_order_lines` (`purchase_order_id`);--> statement-breakpoint
CREATE TABLE `sales_order_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`sales_order_id` text NOT NULL,
	`item_id` text,
	`description` text DEFAULT '' NOT NULL,
	`qty` text NOT NULL,
	`unit_price` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`line_total` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`sales_order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sales_order_lines_sales_order_id_idx` ON `sales_order_lines` (`sales_order_id`);--> statement-breakpoint
CREATE TABLE `sales_quote_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`sales_quote_id` text NOT NULL,
	`item_id` text,
	`description` text DEFAULT '' NOT NULL,
	`qty` text NOT NULL,
	`unit_price` text NOT NULL,
	`tax_rate` text DEFAULT '0' NOT NULL,
	`line_total` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`sales_quote_id`) REFERENCES `sales_quotes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sales_quote_lines_sales_quote_id_idx` ON `sales_quote_lines` (`sales_quote_id`);--> statement-breakpoint
-- Hand-edited: drizzle-kit emitted a full table rebuild of customers/suppliers
-- just to swap the column-level UNIQUE(code) for a partial unique index.
-- A rebuild (DROP TABLE on an FK parent inside the migrator's transaction,
-- where PRAGMA foreign_keys cannot be toggled) is unsafe for existing data,
-- so it is replaced by the equivalent index swap. The snapshot is unchanged.
DROP INDEX IF EXISTS `customers_code_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `customers_code_active_unique` ON `customers` (`code`) WHERE deleted_at IS NULL;--> statement-breakpoint
DROP INDEX IF EXISTS `items_sku_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `items_sku_active_unique` ON `items` (`sku`) WHERE deleted_at IS NULL;--> statement-breakpoint
DROP INDEX IF EXISTS `suppliers_code_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `suppliers_code_active_unique` ON `suppliers` (`code`) WHERE deleted_at IS NULL;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `prev_hash` text;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `row_hash` text;--> statement-breakpoint
ALTER TABLE `journal_entry_lines` ADD `original_currency_code` text;--> statement-breakpoint
ALTER TABLE `journal_entry_lines` ADD `original_amount` text;--> statement-breakpoint
ALTER TABLE `payments_made` ADD `amount_base` text;--> statement-breakpoint
ALTER TABLE `payments_made` ADD `voided_at_utc` integer;--> statement-breakpoint
ALTER TABLE `payments_received` ADD `amount_base` text;--> statement-breakpoint
ALTER TABLE `payments_received` ADD `voided_at_utc` integer;--> statement-breakpoint
ALTER TABLE `purchase_orders` ADD `tax_amount` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_orders` ADD `document_number` text;--> statement-breakpoint
ALTER TABLE `purchase_orders` ADD `deleted_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_orders_document_number_unique` ON `purchase_orders` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `sales_quote_id` text;--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `document_number` text;--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `voided_at_utc` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `sales_invoices_document_number_unique` ON `sales_invoices` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_orders` ADD `tax_amount` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_orders` ADD `document_number` text;--> statement-breakpoint
CREATE UNIQUE INDEX `sales_orders_document_number_unique` ON `sales_orders` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_quotes` ADD `tax_amount` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_quotes` ADD `document_number` text;--> statement-breakpoint
CREATE UNIQUE INDEX `sales_quotes_document_number_unique` ON `sales_quotes` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
ALTER TABLE `vendor_bills` ADD `document_number` text;--> statement-breakpoint
ALTER TABLE `vendor_bills` ADD `voided_at_utc` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `vendor_bills_document_number_unique` ON `vendor_bills` (`document_number`) WHERE document_number IS NOT NULL;--> statement-breakpoint
-- Custom SQL (not generated): backfill document numbers for existing rows
-- using the default patterns from src/shared/sequenceFormat.ts. The main
-- allocator skips numbers that already exist, so new documents continue
-- after these without colliding.
UPDATE `sales_quotes` SET `document_number` = (
  SELECT 'CDW/SQ-' || printf('%03d', t.rn) || '/' || t.yr FROM (
    SELECT id, strftime('%Y', created_at, 'unixepoch') AS yr,
           ROW_NUMBER() OVER (PARTITION BY strftime('%Y', created_at, 'unixepoch') ORDER BY created_at, id) AS rn
    FROM `sales_quotes`
  ) t WHERE t.id = `sales_quotes`.id
) WHERE `document_number` IS NULL;--> statement-breakpoint
UPDATE `sales_orders` SET `document_number` = (
  SELECT 'CDW/SO-' || printf('%03d', t.rn) || '/' || t.yr FROM (
    SELECT id, strftime('%Y', created_at, 'unixepoch') AS yr,
           ROW_NUMBER() OVER (PARTITION BY strftime('%Y', created_at, 'unixepoch') ORDER BY created_at, id) AS rn
    FROM `sales_orders`
  ) t WHERE t.id = `sales_orders`.id
) WHERE `document_number` IS NULL;--> statement-breakpoint
UPDATE `sales_invoices` SET `document_number` = (
  SELECT 'CDW/INV-' || printf('%03d', t.rn) || '/' || t.yr FROM (
    SELECT id, strftime('%Y', created_at, 'unixepoch') AS yr,
           ROW_NUMBER() OVER (PARTITION BY strftime('%Y', created_at, 'unixepoch') ORDER BY created_at, id) AS rn
    FROM `sales_invoices`
  ) t WHERE t.id = `sales_invoices`.id
) WHERE `document_number` IS NULL;--> statement-breakpoint
UPDATE `purchase_orders` SET `document_number` = (
  SELECT 'CDW/PO-' || printf('%03d', t.rn) || '/' || t.yr FROM (
    SELECT id, strftime('%Y', created_at, 'unixepoch') AS yr,
           ROW_NUMBER() OVER (PARTITION BY strftime('%Y', created_at, 'unixepoch') ORDER BY created_at, id) AS rn
    FROM `purchase_orders`
  ) t WHERE t.id = `purchase_orders`.id
) WHERE `document_number` IS NULL;--> statement-breakpoint
UPDATE `vendor_bills` SET `document_number` = (
  SELECT 'CDW/BILL-' || printf('%03d', t.rn) || '/' || t.yr FROM (
    SELECT id, strftime('%Y', created_at, 'unixepoch') AS yr,
           ROW_NUMBER() OVER (PARTITION BY strftime('%Y', created_at, 'unixepoch') ORDER BY created_at, id) AS rn
    FROM `vendor_bills`
  ) t WHERE t.id = `vendor_bills`.id
) WHERE `document_number` IS NULL;--> statement-breakpoint
-- Custom SQL (not generated): audit_log is append-only at the SQL layer.
CREATE TRIGGER IF NOT EXISTS `audit_log_no_update` BEFORE UPDATE ON `audit_log`
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `audit_log_no_delete` BEFORE DELETE ON `audit_log`
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
