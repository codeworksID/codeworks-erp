CREATE TABLE `chart_of_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`parent_id` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "chart_of_accounts_type_check" CHECK("chart_of_accounts"."type" IN ('asset','liability','equity','revenue','expense'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chart_of_accounts_code_unique` ON `chart_of_accounts` (`code`);--> statement-breakpoint
CREATE INDEX `chart_of_accounts_parent_id_idx` ON `chart_of_accounts` (`parent_id`);--> statement-breakpoint
CREATE INDEX `chart_of_accounts_is_active_idx` ON `chart_of_accounts` (`is_active`);--> statement-breakpoint
CREATE TABLE `journal_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`ts_utc` integer NOT NULL,
	`memo` text NOT NULL,
	`ref_type` text,
	`ref_id` text,
	`posted_by_user_id` text,
	`deleted_at` integer,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`posted_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `journal_entries_ts_utc_idx` ON `journal_entries` (`ts_utc`);--> statement-breakpoint
CREATE INDEX `journal_entries_ref_type_ref_id_idx` ON `journal_entries` (`ref_type`,`ref_id`);--> statement-breakpoint
CREATE INDEX `journal_entries_deleted_at_idx` ON `journal_entries` (`deleted_at`);--> statement-breakpoint
CREATE TABLE `journal_entry_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`journal_entry_id` text NOT NULL,
	`account_id` text NOT NULL,
	`debit` text DEFAULT '0' NOT NULL,
	`credit` text DEFAULT '0' NOT NULL,
	`currency_code` text NOT NULL,
	`fx_rate_locked` text DEFAULT '1' NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`journal_entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`currency_code`) REFERENCES `currencies`(`code`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `journal_entry_lines_journal_entry_id_idx` ON `journal_entry_lines` (`journal_entry_id`);--> statement-breakpoint
CREATE INDEX `journal_entry_lines_account_id_idx` ON `journal_entry_lines` (`account_id`);