CREATE TABLE crm_stages (id TEXT PRIMARY KEY NOT NULL, system_key TEXT, name TEXT, sort_order INTEGER NOT NULL, is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX crm_stages_system_key_unique ON crm_stages (system_key);
--> statement-breakpoint
INSERT INTO crm_stages (id, system_key, name, sort_order, is_active, created_at, updated_at) VALUES ('stage-new','new',NULL,0,1,0,0), ('stage-qualified','qualified',NULL,1,1,0,0), ('stage-proposal','proposal',NULL,2,1,0,0), ('stage-negotiation','negotiation',NULL,3,1,0,0);
--> statement-breakpoint
CREATE TABLE crm_leads (id TEXT PRIMARY KEY NOT NULL, contact_name TEXT NOT NULL, company TEXT, email TEXT, phone TEXT, source TEXT, status TEXT NOT NULL CHECK (status IN ('new','contacted','qualified','disqualified','converted')), customer_id TEXT REFERENCES customers(id), owner_user_id TEXT NOT NULL REFERENCES users(id), note TEXT, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
--> statement-breakpoint
CREATE INDEX crm_leads_owner_idx ON crm_leads (owner_user_id);
--> statement-breakpoint
CREATE TABLE crm_deals (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, lead_id TEXT REFERENCES crm_leads(id), customer_id TEXT REFERENCES customers(id), stage_id TEXT NOT NULL REFERENCES crm_stages(id), status TEXT NOT NULL CHECK (status IN ('open','won','lost')), expected_value TEXT NOT NULL, expected_close_date TEXT, probability INTEGER NOT NULL CHECK (probability BETWEEN 0 AND 100), lost_reason TEXT, quote_id TEXT REFERENCES sales_quotes(id), closed_at INTEGER, owner_user_id TEXT NOT NULL REFERENCES users(id), note TEXT, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
--> statement-breakpoint
CREATE INDEX crm_deals_owner_idx ON crm_deals (owner_user_id);
--> statement-breakpoint
CREATE TABLE crm_deal_lines (id TEXT PRIMARY KEY NOT NULL, deal_id TEXT NOT NULL REFERENCES crm_deals(id), item_id TEXT NOT NULL REFERENCES items(id), qty TEXT NOT NULL, unit_price TEXT NOT NULL, tax_rate TEXT NOT NULL, sort_order INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE crm_activities (id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('call','meeting','task')), subject TEXT NOT NULL, note TEXT, due_at_utc INTEGER NOT NULL, remind_at_utc INTEGER, lead_id TEXT REFERENCES crm_leads(id), deal_id TEXT REFERENCES crm_deals(id), assigned_user_id TEXT NOT NULL REFERENCES users(id), done_at INTEGER, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, CHECK (lead_id IS NULL OR deal_id IS NULL));
--> statement-breakpoint
CREATE INDEX crm_activities_assignee_idx ON crm_activities (assigned_user_id, done_at);
--> statement-breakpoint
CREATE TABLE hr_employee_users (employee_id TEXT PRIMARY KEY NOT NULL REFERENCES employees(id), user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX hr_employee_users_user_unique ON hr_employee_users (user_id);
--> statement-breakpoint
CREATE TABLE attendance_records (id TEXT PRIMARY KEY NOT NULL, employee_id TEXT NOT NULL REFERENCES employees(id), work_date TEXT NOT NULL, clock_in_utc INTEGER NOT NULL, clock_out_utc INTEGER, source TEXT NOT NULL CHECK (source IN ('app','import','manual')), note TEXT, created_by_user_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX attendance_records_employee_date_unique ON attendance_records (employee_id, work_date);
