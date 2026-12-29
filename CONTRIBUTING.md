# Contributing

Issues and pull requests are welcome. This page covers how to run the project, what it
is built with, and what to check before you send a change.

## Set up

CodeWorks ERP is one app: React screens in a Tauri 2 window, with a backend in Rust. You
develop it on Windows 10 or 11, 64-bit, or on a Mac. You need:

- **Node.js** 20.19 or newer in the 20 line, or 22.12 or newer, with npm.
- **Rust**, through [rustup](https://rustup.rs). `rust-toolchain.toml` picks the version.
- On Windows, **Microsoft C++ Build Tools** with the "Desktop development with C++" workload.
- On Windows, **Microsoft Edge WebView2**. Windows 11 includes it.
- On a Mac, **Xcode** or its command line tools (`xcode-select --install`).

```bash
npm ci
npm run dev
```

The first `npm run dev` compiles the Rust code, so it takes longer than the next ones. The
app then opens at the first-run setup: there is no default account and no demo data.

A development build keeps its data in `%APPDATA%\com.codeworks.erp.dev`, apart from an
installed copy. On a Mac that is `~/Library/Application Support/com.codeworks.erp.dev`, and
macOS may ask for the keychain after you change the Rust code. To start over, close the app and delete that folder. Set `ERP_DATA_DIR` to
use another folder; only development builds read it.

## Before you open a pull request

```bash
npm run typecheck
npm run lint
npm test
npm run rust:test
npm run test:parity
```

If you changed text in the app, change it in all nine languages; a test checks that no
language is missing a key.

## Key commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Starts the app in development, with hot reload for the screens |
| `npm run dist` | Builds the Windows installer, or on a Mac the disk image |
| `npm run typecheck` | `tsc --noEmit` (strict + `exactOptionalPropertyTypes`) |
| `npm test` | Vitest: the screens and shared code. Needs no Rust |
| `npm run test:watch` | Vitest in watch mode |
| `npm run rust:test` | Rust unit and integration tests |
| `npm run test:parity` | Builds `erp-bridge`, then runs the channel tests in `tests/parity` |
| `npm run gen:channels` | Writes `crates/erp-core/channels.json` again after a channel changed |
| `npm run lint` | Biome check on `src/` and `tests/` |
| `npm run lint:fix` | Biome check + auto-fix |
| `npm run format` | Biome format in place |

## Stack

| Layer | Choice |
| --- | --- |
| Desktop shell | **Tauri 2** with WebView2 (Windows) or WebKit (macOS), in `src-tauri/` |
| Backend | **Rust**, in `crates/erp-core/` |
| Screens | **React 19** + TypeScript, Tailwind CSS, Radix UI primitives, built with Vite |
| Data | **SQLite** through `rusqlite` (WAL mode), one file per company |
| Migrations | SQL files in `drizzle/`, applied by the Rust core at start |
| Validation | Every payload is checked in Rust before a handler runs |
| Money | `rust_decimal` in Rust, `decimal.js` in the screens. Never floating-point numbers |
| i18n | `react-intl`; locale dictionaries in `src/renderer/i18n/`, one file per language |

[`docs/architecture.md`](docs/architecture.md) explains how the parts work together.
[`docs/migrations/add-module.md`](docs/migrations/add-module.md) lists the steps to add a
module.

## Releasing

Follow [`docs/release-runbook.md`](docs/release-runbook.md). Code signing is covered in
[`docs/signing.md`](docs/signing.md).
