-- Bills, sales by item and voids look up the stock movements of one document.
CREATE INDEX stock_movements_ref_type_ref_id_idx ON stock_movements (ref_type, ref_id);
--> statement-breakpoint
-- Invoice lists and search show the newest first.
CREATE INDEX sales_invoices_created_at_idx ON sales_invoices (created_at);
--> statement-breakpoint
-- Trash reads the deletions out of an audit log that is mostly other rows.
CREATE INDEX audit_log_deletes_ts_utc_idx ON audit_log (ts_utc) WHERE action = 'delete';
