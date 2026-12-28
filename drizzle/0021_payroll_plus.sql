CREATE TABLE `employee_allowances` (
	`id` text PRIMARY KEY NOT NULL,
	`employee_id` text NOT NULL,
	`name` text NOT NULL,
	`amount` text NOT NULL,
	`kind` text DEFAULT 'fixed' NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `employee_allowances_employee_idx` ON `employee_allowances` (`employee_id`);--> statement-breakpoint
CREATE TABLE `employee_loans` (
	`id` text PRIMARY KEY NOT NULL,
	`employee_id` text NOT NULL,
	`date` integer NOT NULL,
	`amount` text NOT NULL,
	`installment` text NOT NULL,
	`note` text,
	`cash_account_code` text NOT NULL,
	`voided_at` integer,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `employee_loans_employee_idx` ON `employee_loans` (`employee_id`);--> statement-breakpoint
ALTER TABLE `employees` ADD `overtime_eligible` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `employees` ADD `annual_leave` text DEFAULT '12' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `unpaid_days` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `leave_days` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `ot_workday_hours` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `ot_workday_days` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `ot_restday_hours` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `ot_restday_days` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `thr` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `loan_deduction` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `allowances_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `prorate_days` integer;--> statement-breakpoint
ALTER TABLE `payroll_lines` ADD `month_days` integer;