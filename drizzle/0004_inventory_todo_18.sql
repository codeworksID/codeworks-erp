CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`sku` text NOT NULL,
	`name` text NOT NULL,
	`uom` text DEFAULT 'pcs' NOT NULL,
	`default_cost` text DEFAULT '0' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `items_sku_unique` ON `items` (`sku`);--> statement-breakpoint
CREATE INDEX `items_is_active_idx` ON `items` (`is_active`);--> statement-breakpoint
CREATE TABLE `stock_levels` (
	`item_id` text NOT NULL,
	`warehouse_id` text NOT NULL,
	`qty` text DEFAULT '0' NOT NULL,
	`avg_cost` text DEFAULT '0' NOT NULL,
	PRIMARY KEY(`item_id`, `warehouse_id`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_levels_item_id_idx` ON `stock_levels` (`item_id`);--> statement-breakpoint
CREATE INDEX `stock_levels_warehouse_id_idx` ON `stock_levels` (`warehouse_id`);--> statement-breakpoint
CREATE TABLE `stock_movements` (
	`id` text PRIMARY KEY NOT NULL,
	`ts_utc` integer NOT NULL,
	`item_id` text NOT NULL,
	`warehouse_id` text NOT NULL,
	`qty_in` text DEFAULT '0' NOT NULL,
	`qty_out` text DEFAULT '0' NOT NULL,
	`unit_cost` text DEFAULT '0' NOT NULL,
	`ref_type` text,
	`ref_id` text,
	`created_by_user_id` text,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`warehouse_id`) REFERENCES `warehouses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_movements_item_id_ts_utc_idx` ON `stock_movements` (`item_id`,`ts_utc`);--> statement-breakpoint
CREATE INDEX `stock_movements_warehouse_id_ts_utc_idx` ON `stock_movements` (`warehouse_id`,`ts_utc`);--> statement-breakpoint
CREATE TABLE `warehouses` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`is_default` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `warehouses_code_unique` ON `warehouses` (`code`);--> statement-breakpoint
CREATE INDEX `warehouses_is_default_idx` ON `warehouses` (`is_default`);