-- Several companies in one install (plan multi-company, D4).
-- Rows are written by the app (ensureHomeCompany), so company files stay empty.
CREATE TABLE companies (
  id INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by_user_id TEXT REFERENCES users(id)
);
--> statement-breakpoint
CREATE TABLE company_users (
  company_id INTEGER NOT NULL REFERENCES companies(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, user_id)
);
--> statement-breakpoint
CREATE INDEX company_users_user_idx ON company_users (user_id);
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN company_id INTEGER NOT NULL DEFAULT 1;
