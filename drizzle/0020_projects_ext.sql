CREATE TABLE `project_budget_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`category` text NOT NULL,
	`description` text NOT NULL,
	`qty` text DEFAULT '1' NOT NULL,
	`unit` text,
	`unit_cost` text DEFAULT '0' NOT NULL,
	`amount` text NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `project_budget_lines_project_idx` ON `project_budget_lines` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_change_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`number` text NOT NULL,
	`date` integer NOT NULL,
	`description` text NOT NULL,
	`amount` text NOT NULL,
	`budget_amount` text DEFAULT '0' NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `project_change_orders_project_idx` ON `project_change_orders` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_costs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`category` text NOT NULL,
	`date` integer NOT NULL,
	`description` text NOT NULL,
	`item_id` text,
	`qty` text,
	`unit_cost` text,
	`amount` text NOT NULL,
	`account_code` text NOT NULL,
	`cash_account_code` text,
	`rebillable` integer DEFAULT 0 NOT NULL,
	`invoice_id` text,
	`voided_at` integer,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `project_costs_project_idx` ON `project_costs` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_members` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`role` text,
	`bill_rate` text DEFAULT '0' NOT NULL,
	`cost_rate` text DEFAULT '0' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `project_members_project_idx` ON `project_members` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`due_date` integer,
	`status` text DEFAULT 'todo' NOT NULL,
	`is_milestone` integer DEFAULT 0 NOT NULL,
	`amount` text DEFAULT '0' NOT NULL,
	`invoice_id` text,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `project_tasks_project_idx` ON `project_tasks` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_time` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`member_id` text NOT NULL,
	`date` integer NOT NULL,
	`hours` text NOT NULL,
	`description` text,
	`billable` integer DEFAULT 1 NOT NULL,
	`invoice_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`member_id`) REFERENCES `project_members`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `project_time_project_idx` ON `project_time` (`project_id`);--> statement-breakpoint
ALTER TABLE `project_billings` ADD `dp_recovery` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `project_documents` ADD `category` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `kind` text DEFAULT 'services' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `billing_type` text DEFAULT 'fixed' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `retainer_amount` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `down_payment_pct` text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `withholding_rate` text DEFAULT '0' NOT NULL;