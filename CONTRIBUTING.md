# Contributing

Issues and pull requests are welcome. This page covers how to run the project, what it
is built with, and what to check before you send a change.

## Set up

You need **Node.js 20 or newer**, npm and a C++ toolchain, which `better-sqlite3` uses
to build its native module.

```bash
npm ci
npm run rebuild:native
npm run dev
```

The first `npm run dev` adds a demo company with about six months of sales and purchases.
Sign in with `admin` / `admin`. That account exists only in development; a real install
starts with no users.

## Before you open a pull request

```bash
npm run typecheck
npm run lint
npm run rebuild:native:node
npm test
```

If you changed the Rust core, also run `npm run test:parity`. If you changed text in the
app, change it in all nine languages; a test checks that no language is missing a key.

## Key commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Launch Electron + Vite with hot reload |
| `npm run build` | Compile main / preload / renderer into `dist/` |
| `npm run dist` | Package the installer into `release/` (NSIS on Windows) |
| `npm run preview` | Run a production-style preview of the built app |
| `npm run typecheck` | `tsc --noEmit` (strict + `exactOptionalPropertyTypes`) |
| `npm test` | Full Vitest unit suite (`vitest run`) |
| `npm run test:watch` | Vitest in watch mode |
| `npm run test:e2e` | Playwright end-to-end suite |
| `npm run test:e2e:boot` | First-boot smoke spec only (real Electron launch) |
| `npm run test:e2e:installer` | Windows NSIS installer smoke spec |
| `npm run lint` | Biome check on `src/` and `tests/` |
| `npm run lint:fix` | Biome check + auto-fix |
| `npm run format` | Biome format in place |
| `npm run rebuild:native` | Rebuild `better-sqlite3` against Electron's ABI |
| `npm run db:generate` | `drizzle-kit generate`: emit a migration from schema changes |
| `npm run db:migrate` | `drizzle-kit migrate`: apply pending migrations to `./dev.db` |
| `npm run db:check` | `drizzle-kit check`: validate the migration journal |

**Switching between tests and the app.** `better-sqlite3` is built for either Node or
Electron, not both. Vitest needs the Node build (`npm run rebuild:native:node`, also what
`npm ci` gives you). The app and the Playwright tests need the Electron build
(`npm run rebuild:native`).

**Demo data.** `npm run dev` adds `admin/admin`, `user/user` and the demo company once per
database, never in a packaged build. `ERP_DEV_NO_DEMO=1` skips the demo company, and
`ERP_DEV_NO_SEED=1` skips everything and shows the first-run setup.

**Installer.** `npm run dist` needs the updater and publisher values from
[`.env.example`](.env.example). For a test build that never ships, set
`ERP_ALLOW_UNCONFIGURED_BUILD=1`.

## Stack

| Layer | Choice |
| --- | --- |
| Desktop shell | **Electron 44** (Windows-first; hardened process boundaries) |
| Build tooling | **electron-vite** (main / preload / renderer three-target build) |
| Renderer | **React 19** + TypeScript, Tailwind CSS, Radix UI primitives |
| Data layer | **better-sqlite3** (local SQLite, WAL mode) |
| Schema / migrations | **Drizzle** (schema in `src/main/db/schema.ts`, migrations in `drizzle/`) |
| Validation | **Zod** at every IPC boundary and import entry point |
| Money | `decimal.js`. JS `Number` is forbidden for monetary arithmetic |
| i18n | `react-intl`; locale dictionaries in `src/renderer/i18n/`, one file per language |

## Rust / Tauri port

The backend has moved from TypeScript to Rust. The Rust core owns every module:
sign-in, first-run setup, users, the database, the access gate, settings,
company profile, numbering, currency rates, global search, customers,
suppliers, notifications, the first-run checklist, accounting, bank and cash
accounts, inventory, purchasing, sales, payroll, projects, reports and the
rest. That's 415 of the 415 channel calls. The Tauri app backs up,
restores and runs every screen through that core.

The Electron app stays the shipping product. `npm run test:parity` proves each
channel against the TypeScript backend.

The full guide is [`docs/migrations/tauri-port.md`](docs/migrations/tauri-port.md).

| Command | What it does |
| --- | --- |
| `npm run test:parity` | Runs the comparison suite: each scenario against both the TypeScript backend and the Rust port |
| `npm run rust:build` | Builds the `erp-bridge` binary the comparison suite drives |
| `npm run rust:test` | Runs the Rust unit and integration tests |

The comparison suite has its own Vitest config and its own run, so the
everyday `npm test` stays fast and doesn't need Rust installed.

## Releasing

- [ ] **Code signing.** Set `publisherName` in `electron-builder.yml` to your
      certificate's exact CN (marked `TODO(release)` in the file). A wrong
      value breaks Windows "Verified publisher" display *and* the updater's
      signature check. See [`docs/signing.md`](docs/signing.md).
- [ ] **Pepper.** Ship production builds with a real `AUTH_ARGON_PEPPER`
      secret. The dev default (`dev-pepper-do-not-ship-…`) is a loud
      placeholder and must never reach production.
- [ ] **Release runbook.** Follow
      [`docs/release-runbook.md`](docs/release-runbook.md) for staged rollout
      percentages and the updater verification procedure.
