CREATE TABLE `tax_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`rate` text NOT NULL,
	`kind` text NOT NULL,
	`is_withholding` integer DEFAULT 0 NOT NULL,
	`output_account_code` text,
	`input_account_code` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "tax_codes_kind_check" CHECK("tax_codes"."kind" IN ('sales','purchase','both'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tax_codes_code_unique` ON `tax_codes` (`code`);--> statement-breakpoint
ALTER TABLE `sales_invoice_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `vendor_bill_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `sales_quote_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `sales_order_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `purchase_order_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `sales_credit_note_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `purchase_debit_note_lines` ADD `tax_code_id` text REFERENCES tax_codes(id);--> statement-breakpoint
ALTER TABLE `sales_invoices` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `vendor_bills` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_quotes` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_orders` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_orders` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_credit_notes` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_debit_notes` ADD `prices_include_tax` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE currencies SET decimal_places = 0 WHERE code = 'IDR';
