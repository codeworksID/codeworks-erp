CREATE TABLE leave_types (id TEXT PRIMARY KEY NOT NULL, system_key TEXT, name TEXT, is_paid INTEGER NOT NULL CHECK (is_paid IN (0,1)), track_balance INTEGER NOT NULL CHECK (track_balance IN (0,1)), days_per_year TEXT, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)), sort_order INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX leave_types_system_key_unique ON leave_types (system_key);
--> statement-breakpoint
INSERT INTO leave_types (id, system_key, name, is_paid, track_balance, days_per_year, is_active, sort_order, created_at, updated_at) VALUES ('lt-annual','annual',NULL,1,1,NULL,1,0,0,0), ('lt-sick','sick',NULL,1,0,NULL,1,1,0,0), ('lt-unpaid','unpaid',NULL,0,0,NULL,1,2,0,0);
--> statement-breakpoint
CREATE TABLE leave_entitlements (employee_id TEXT NOT NULL REFERENCES employees(id), leave_type_id TEXT NOT NULL REFERENCES leave_types(id), year INTEGER NOT NULL, days TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (employee_id, leave_type_id, year));
--> statement-breakpoint
CREATE TABLE leave_requests (id TEXT PRIMARY KEY NOT NULL, employee_id TEXT NOT NULL REFERENCES employees(id), leave_type_id TEXT NOT NULL REFERENCES leave_types(id), start_date TEXT NOT NULL, end_date TEXT NOT NULL, days TEXT NOT NULL, reason TEXT, status TEXT NOT NULL CHECK (status IN ('submitted','approved','rejected','cancelled')), requested_by_user_id TEXT REFERENCES users(id), decided_by_user_id TEXT REFERENCES users(id), decided_at INTEGER, decision_note TEXT, deduct_in_payroll INTEGER NOT NULL DEFAULT 0 CHECK (deduct_in_payroll IN (0,1)), payroll_run_id TEXT REFERENCES payroll_runs(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX leave_requests_employee_idx ON leave_requests (employee_id, start_date);
--> statement-breakpoint
CREATE TABLE expense_categories (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, account_code TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE employee_advances (id TEXT PRIMARY KEY NOT NULL, employee_id TEXT NOT NULL REFERENCES employees(id), issued_at_utc INTEGER NOT NULL, amount TEXT NOT NULL, cash_account_id TEXT NOT NULL REFERENCES chart_of_accounts(id), note TEXT, status TEXT NOT NULL CHECK (status IN ('open','closed','void')), created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE expense_claims (id TEXT PRIMARY KEY NOT NULL, employee_id TEXT NOT NULL REFERENCES employees(id), status TEXT NOT NULL CHECK (status IN ('draft','submitted','approved','rejected','paid','cancelled','void')), title TEXT NOT NULL, note TEXT, total TEXT NOT NULL, tax_total TEXT NOT NULL, advance_id TEXT REFERENCES employee_advances(id), settled_from_advance TEXT NOT NULL DEFAULT '0.0000', payable TEXT NOT NULL DEFAULT '0.0000', submitted_at INTEGER, decided_by_user_id TEXT REFERENCES users(id), decided_at INTEGER, decision_note TEXT, approved_at_utc INTEGER, paid_at_utc INTEGER, paid_cash_account_id TEXT REFERENCES chart_of_accounts(id), created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE expense_claim_lines (id TEXT PRIMARY KEY NOT NULL, claim_id TEXT NOT NULL REFERENCES expense_claims(id), expense_date TEXT NOT NULL, category_id TEXT NOT NULL REFERENCES expense_categories(id), description TEXT, amount TEXT NOT NULL, tax_code_id TEXT REFERENCES tax_codes(id), tax_rate TEXT NOT NULL, tax_amount TEXT NOT NULL, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE employee_advance_settlements (id TEXT PRIMARY KEY NOT NULL, advance_id TEXT NOT NULL REFERENCES employee_advances(id), kind TEXT NOT NULL CHECK (kind IN ('claim','return')), claim_id TEXT REFERENCES expense_claims(id), amount TEXT NOT NULL, cash_account_id TEXT REFERENCES chart_of_accounts(id), at_utc INTEGER NOT NULL, created_at INTEGER NOT NULL);
