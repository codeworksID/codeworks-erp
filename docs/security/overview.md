# Security

- **Passwords:** argon2id with a **pepper**, a random secret made for each install and
  locked with Windows DPAPI. Sessions use random tokens; only their SHA-256 digest is
  stored. After five failed sign-ins the app makes you wait, longer each time.
- **Access:** the screens only show data. Every call goes to the Rust core, which checks
  the sender, the session, the role, the company and the payload before it does anything.
- **The window:** it opens only the app's own pages, and a strict content security policy
  (`default-src 'self'`) blocks code from anywhere else. PDF pages are made with scripts
  turned off.
- **Updates:** the app installs an update only if its signature matches the public key
  built into the app. A build without that key never looks for updates.
- **Activity log:** changes are added to a log in which each row carries a hash of the one
  before, so a changed row can be found. Passwords and other secrets are left out.
- **Backups:** on demand and every night at 03:00; the app keeps the last seven nightly
  ones. A restore is checked first and runs at the next start, before the database opens.
- **Data on disk:** the database is not encrypted by the app. See
  [encryption at rest](encryption-at-rest.md).

See also [`docs/signing.md`](../signing.md) for code signing.
