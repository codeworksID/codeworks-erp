ALTER TABLE `items` ADD `item_type` text DEFAULT 'stock' NOT NULL;--> statement-breakpoint
ALTER TABLE `items` ADD `expense_account_id` text REFERENCES chart_of_accounts(id);