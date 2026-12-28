CREATE TABLE item_stock_settings (item_id TEXT PRIMARY KEY NOT NULL REFERENCES items(id), tracking TEXT NOT NULL DEFAULT 'none' CHECK (tracking IN ('none','batch','serial')), preferred_supplier_id TEXT REFERENCES suppliers(id), weight_kg TEXT, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE stock_lots (id TEXT PRIMARY KEY NOT NULL, item_id TEXT NOT NULL REFERENCES items(id), lot_no TEXT NOT NULL, expiry_date TEXT, mfg_date TEXT, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX stock_lots_item_lot_unique ON stock_lots (item_id, lot_no);
--> statement-breakpoint
CREATE TABLE stock_lot_levels (lot_id TEXT NOT NULL REFERENCES stock_lots(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), qty TEXT NOT NULL, PRIMARY KEY (lot_id, warehouse_id));
--> statement-breakpoint
CREATE TABLE stock_movement_lots (movement_id TEXT NOT NULL REFERENCES stock_movements(id), lot_id TEXT NOT NULL REFERENCES stock_lots(id), qty TEXT NOT NULL, PRIMARY KEY (movement_id, lot_id));
--> statement-breakpoint
CREATE TABLE document_line_lots (id TEXT PRIMARY KEY NOT NULL, doc_type TEXT NOT NULL, doc_id TEXT NOT NULL, line_id TEXT NOT NULL, lot_no TEXT NOT NULL, qty TEXT NOT NULL, expiry_date TEXT, mfg_date TEXT, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX document_line_lots_doc_idx ON document_line_lots (doc_type, doc_id);
--> statement-breakpoint
CREATE TABLE landed_costs (id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL CHECK (status IN ('draft','posted','void')), issued_at_utc INTEGER NOT NULL, method TEXT NOT NULL CHECK (method IN ('qty','value','weight')), target_type TEXT NOT NULL CHECK (target_type IN ('goods_receipt','vendor_bill')), target_id TEXT NOT NULL, total TEXT NOT NULL, note TEXT, posted_at_utc INTEGER, voided_at_utc INTEGER, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE landed_cost_charges (id TEXT PRIMARY KEY NOT NULL, landed_cost_id TEXT NOT NULL REFERENCES landed_costs(id), vendor_bill_line_id TEXT REFERENCES vendor_bill_lines(id), description TEXT NOT NULL, amount TEXT NOT NULL, account_code TEXT NOT NULL, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE landed_cost_lines (id TEXT PRIMARY KEY NOT NULL, landed_cost_id TEXT NOT NULL REFERENCES landed_costs(id), item_id TEXT NOT NULL REFERENCES items(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), source_line_id TEXT NOT NULL, qty TEXT NOT NULL, line_value TEXT NOT NULL, weight TEXT NOT NULL, allocated TEXT NOT NULL, capitalized TEXT, expensed TEXT, avg_before TEXT, avg_after TEXT, movement_count_at_post INTEGER, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE reorder_rules (item_id TEXT NOT NULL REFERENCES items(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), reorder_level TEXT NOT NULL, reorder_qty TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (item_id, warehouse_id));
--> statement-breakpoint
CREATE TABLE reorder_po_links (purchase_order_id TEXT PRIMARY KEY NOT NULL REFERENCES purchase_orders(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id));
--> statement-breakpoint
CREATE TABLE `audit_log_new` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_user_id` text REFERENCES `users`(`id`),
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`action` text NOT NULL,
	`before_json` text,
	`after_json` text,
	`ts_utc` integer NOT NULL,
	`prev_hash` text,
	`row_hash` text,
	CONSTRAINT "audit_log_action_check" CHECK("audit_log_new"."action" IN ('create','update','save','post','void','delete','restore','login','logout','license_activate','license_deactivate','backup','restore_db'))
);
--> statement-breakpoint
INSERT INTO `audit_log_new` (`id`, `actor_user_id`, `entity`, `entity_id`, `action`, `before_json`, `after_json`, `ts_utc`, `prev_hash`, `row_hash`)
SELECT `id`, `actor_user_id`, `entity`, `entity_id`, `action`, `before_json`, `after_json`, `ts_utc`, `prev_hash`, `row_hash` FROM `audit_log` ORDER BY rowid;
--> statement-breakpoint
DROP TABLE `audit_log`;
--> statement-breakpoint
ALTER TABLE `audit_log_new` RENAME TO `audit_log`;
--> statement-breakpoint
CREATE INDEX `audit_log_ts_utc_idx` ON `audit_log` (`ts_utc`);
--> statement-breakpoint
CREATE INDEX `audit_log_entity_entity_id_ts_utc_idx` ON `audit_log` (`entity`,`entity_id`,`ts_utc`);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `audit_log_no_update` BEFORE UPDATE ON `audit_log`
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `audit_log_no_delete` BEFORE DELETE ON `audit_log`
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
