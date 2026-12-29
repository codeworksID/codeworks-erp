# Replacing Drizzle (0.1.0 only)

This guide was about the TypeScript backend of version 0.1.0. That backend is gone. The app
has no ORM: the Rust core runs its SQL through `rusqlite` and applies the migrations in
`drizzle/` itself (`crates/erp-core/src/db.rs`). The folder name and the
`__drizzle_migrations` table stayed, so that databases from 0.1.0 keep working.

To add a table, see [Adding a module](add-module.md). The old text is in the Git history.
