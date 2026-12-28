CREATE TABLE boms (id TEXT PRIMARY KEY NOT NULL, item_id TEXT NOT NULL REFERENCES items(id), output_qty TEXT NOT NULL, labour_cost TEXT NOT NULL DEFAULT '0.0000', overhead_cost TEXT NOT NULL DEFAULT '0.0000', is_active INTEGER NOT NULL DEFAULT 1, note TEXT, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX boms_item_unique ON boms (item_id);
--> statement-breakpoint
CREATE TABLE bom_lines (id TEXT PRIMARY KEY NOT NULL, bom_id TEXT NOT NULL REFERENCES boms(id), component_item_id TEXT NOT NULL REFERENCES items(id), qty TEXT NOT NULL, note TEXT, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX bom_lines_bom_idx ON bom_lines (bom_id);
--> statement-breakpoint
CREATE INDEX bom_lines_component_idx ON bom_lines (component_item_id);
--> statement-breakpoint
CREATE TABLE work_orders (id TEXT PRIMARY KEY NOT NULL, document_number TEXT, status TEXT NOT NULL CHECK (status IN ('draft','completed','void')), item_id TEXT NOT NULL REFERENCES items(id), bom_id TEXT REFERENCES boms(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), qty TEXT NOT NULL, labour_cost_per_unit TEXT NOT NULL, overhead_cost_per_unit TEXT NOT NULL, issued_at_utc INTEGER NOT NULL, due_at_utc INTEGER, parent_work_order_id TEXT REFERENCES work_orders(id), note TEXT, produced_qty TEXT, material_cost TEXT, labour_cost TEXT, overhead_cost TEXT, scrap_cost TEXT, total_cost TEXT, unit_cost TEXT, completed_at_utc INTEGER, voided_at_utc INTEGER, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX work_orders_number_unique ON work_orders (document_number) WHERE document_number IS NOT NULL;
--> statement-breakpoint
CREATE INDEX work_orders_status_idx ON work_orders (status);
--> statement-breakpoint
CREATE INDEX work_orders_item_idx ON work_orders (item_id);
--> statement-breakpoint
CREATE INDEX work_orders_parent_idx ON work_orders (parent_work_order_id);
--> statement-breakpoint
CREATE TABLE work_order_materials (id TEXT PRIMARY KEY NOT NULL, work_order_id TEXT NOT NULL REFERENCES work_orders(id), item_id TEXT NOT NULL REFERENCES items(id), required_qty TEXT NOT NULL, consumed_qty TEXT, scrap_qty TEXT, unit_cost TEXT, consumed_cost TEXT, scrap_cost TEXT, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX work_order_materials_wo_idx ON work_order_materials (work_order_id);
