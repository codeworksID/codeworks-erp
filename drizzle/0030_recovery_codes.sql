-- One recovery code per person, to set a new password after forgetting it.
-- Only sha256(code) is stored; the code itself is shown once. Rows live in
-- the home file only, so company files stay empty.
CREATE TABLE recovery_codes (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
