CREATE TABLE `import_mappings` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`entity` text NOT NULL,
	`file_format` text NOT NULL,
	`mapping_json` text NOT NULL,
	`created_by_user_id` text,
	`created_at` integer DEFAULT (strftime('%s','now')) NOT NULL,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `import_mappings_entity_idx` ON `import_mappings` (`entity`);--> statement-breakpoint
CREATE INDEX `import_mappings_created_at_idx` ON `import_mappings` (`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `import_mappings_name_unique` ON `import_mappings` (`name`);