CREATE TABLE `bank_statement_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`tx_date` integer NOT NULL,
	`description` text NOT NULL,
	`reference` text,
	`amount` text NOT NULL,
	`journal_line_id` text,
	`import_id` text NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`journal_line_id`) REFERENCES `journal_entry_lines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `bank_statement_lines_account_date_idx` ON `bank_statement_lines` (`account_id`,`tx_date`);--> statement-breakpoint
CREATE UNIQUE INDEX `bank_statement_lines_journal_line_unique` ON `bank_statement_lines` (`journal_line_id`) WHERE journal_line_id IS NOT NULL;--> statement-breakpoint
CREATE TABLE `cash_accounts` (
	`account_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`bank_name` text,
	`account_number` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action
);
