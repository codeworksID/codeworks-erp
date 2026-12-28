CREATE TABLE `fixed_asset_depreciation` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`period` text NOT NULL,
	`amount` text NOT NULL,
	`journal_entry_id` text NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `fixed_assets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`journal_entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fixed_asset_depreciation_asset_period_unique` ON `fixed_asset_depreciation` (`asset_id`,`period`);--> statement-breakpoint
CREATE TABLE `fixed_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`category` text,
	`acquired_at` integer NOT NULL,
	`cost` text NOT NULL,
	`salvage_value` text DEFAULT '0' NOT NULL,
	`useful_life_months` integer NOT NULL,
	`asset_account_id` text NOT NULL,
	`accumulated_account_id` text NOT NULL,
	`expense_account_id` text NOT NULL,
	`acquisition_entry_id` text,
	`status` text DEFAULT 'active' NOT NULL,
	`disposed_at` integer,
	`disposal_proceeds` text,
	`disposal_entry_id` text,
	`notes` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`asset_account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`accumulated_account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`expense_account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`acquisition_entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`disposal_entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fixed_assets_code_unique` ON `fixed_assets` (`code`);