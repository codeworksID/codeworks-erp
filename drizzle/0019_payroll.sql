CREATE TABLE `employees` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`nik` text,
	`npwp` text,
	`ptkp_status` text DEFAULT 'TK/0' NOT NULL,
	`position` text,
	`join_date` integer,
	`end_date` integer,
	`base_salary` text DEFAULT '0' NOT NULL,
	`fixed_allowance` text DEFAULT '0' NOT NULL,
	`bpjs_kesehatan` integer DEFAULT 1 NOT NULL,
	`bpjs_ketenagakerjaan` integer DEFAULT 1 NOT NULL,
	`bank_name` text,
	`bank_account` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `employees_code_unique` ON `employees` (`code`);--> statement-breakpoint
CREATE TABLE `payroll_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`employee_id` text NOT NULL,
	`ptkp_status` text NOT NULL,
	`salary` text NOT NULL,
	`allowance` text NOT NULL,
	`overtime` text DEFAULT '0' NOT NULL,
	`bonus` text DEFAULT '0' NOT NULL,
	`other_deduction` text DEFAULT '0' NOT NULL,
	`final_period` integer DEFAULT 0 NOT NULL,
	`result_json` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `payroll_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `payroll_lines_run_employee_unique` ON `payroll_lines` (`run_id`,`employee_id`);--> statement-breakpoint
CREATE TABLE `payroll_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`period` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`paid_at` integer,
	`cash_account_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`cash_account_id`) REFERENCES `chart_of_accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `payroll_runs_period_idx` ON `payroll_runs` (`period`);