# Security

- **Passwords:** argon2id with a **pepper** (`AUTH_ARGON_PEPPER`) applied on
  both hash and verify. Sessions use random 32-byte tokens; only their SHA-256
  digest is stored. Failed logins are throttled (5 failures → exponential
  backoff).
- **Update integrity:** `electron-updater` runs with signature verification and
  a code-signature check (`verifyUpdateCodeSignature`) so a staged update is
  refused unless it is signed by the expected publisher.
- **Process isolation:** the renderer is a view layer only. All database,
  filesystem, and RBAC operations live in the main process behind a typed,
  Zod-validated IPC bridge with `contextIsolation: true`, `sandbox: true`, and
  `nodeIntegration: false`. A strict CSP (`default-src 'self'`) is injected
  before any HTML loads.
- **Renderer never sees:** the `better-sqlite3` handle or any file path outside
  what the user picked in a dialog.
- **Audit trail:** every mutation appends to an append-only `audit_log`
  (365-day rolling prune), with PII-safe payloads.
- **Backups:** manual snapshot export plus a nightly 03:00 rotation (7
  generations). Restore is atomic (verify → extract → rename) and runs on the
  next boot before the DB opens.

See also [`docs/signing.md`](../signing.md) for code-signing configuration.
