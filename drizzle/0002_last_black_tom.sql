CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_user_id` text,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`action` text NOT NULL,
	`before_json` text,
	`after_json` text,
	`ts_utc` integer NOT NULL,
	FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "audit_log_action_check" CHECK("audit_log"."action" IN ('create','update','delete','restore','login','logout','license_activate','license_deactivate','backup','restore_db'))
);
--> statement-breakpoint
CREATE INDEX `audit_log_ts_utc_idx` ON `audit_log` (`ts_utc`);--> statement-breakpoint
CREATE INDEX `audit_log_entity_entity_id_ts_utc_idx` ON `audit_log` (`entity`,`entity_id`,`ts_utc`);