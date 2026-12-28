CREATE TABLE `pos_sales` (
	`id` text PRIMARY KEY NOT NULL,
	`shift_id` text NOT NULL,
	`invoice_id` text NOT NULL,
	`total` text NOT NULL,
	`cash_paid` text NOT NULL,
	`other_paid` text NOT NULL,
	`other_method` text,
	`cash_tendered` text NOT NULL,
	`change` text NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`shift_id`) REFERENCES `pos_shifts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `pos_sales_shift_idx` ON `pos_sales` (`shift_id`);--> statement-breakpoint
CREATE TABLE `pos_shifts` (
	`id` text PRIMARY KEY NOT NULL,
	`number` text NOT NULL,
	`cashier_user_id` text,
	`cash_account_id` text NOT NULL,
	`opened_at` integer NOT NULL,
	`opening_cash` text NOT NULL,
	`closed_at` integer,
	`expected_cash` text,
	`counted_cash` text,
	`difference_entry_id` text,
	`notes` text,
	FOREIGN KEY (`cashier_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`cash_account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`difference_entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pos_shifts_number_unique` ON `pos_shifts` (`number`);--> statement-breakpoint
ALTER TABLE `items` ADD `barcode` text;