ALTER TABLE `sales_orders` ADD `deleted_at` integer;--> statement-breakpoint
CREATE INDEX `sales_orders_deleted_at_idx` ON `sales_orders` (`deleted_at`);--> statement-breakpoint
ALTER TABLE `sales_quotes` ADD `deleted_at` integer;--> statement-breakpoint
CREATE INDEX `sales_quotes_deleted_at_idx` ON `sales_quotes` (`deleted_at`);