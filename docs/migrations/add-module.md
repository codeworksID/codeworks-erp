# Adding a module

The steps to add a module, or a channel to one that exists. Read
[`architecture.md`](../architecture.md) first. For an example to copy, follow `leave:*`
(leave types and requests) through the files below.

## 1. Tables

Add `drizzle/NNNN_name.sql` with the next number, and an entry at the end of
`drizzle/meta/_journal.json`. Its `tag` is the file name without `.sql`, and its `when`
must be higher than the one before it: the app only applies newer entries.

- Put `--> statement-breakpoint` between statements.
- Never change a migration that has shipped. Add a new one.
- Every company file gets the same tables.
- Ids are text. Money and quantities are text, never `real`.
- Records people can delete get a `deleted_at` column, so Trash can bring them back.
- Add an index for foreign keys and for the columns a list filters or sorts by.

## 2. Channels

1. Declare the channel with its request and response types in `src/shared/`.
2. Give it a policy (`public`, `authenticated` or `admin`) and a scope (`company`, unless
   it is about the whole install).
3. Add its method to `src/shared/api-methods.ts`, so screens can call `window.api.<method>`.
4. Run `npm run gen:channels`.

## 3. The Rust side

1. Write `crates/erp-core/src/<module>.rs` with a `handle` function, and add it to
   `lib.rs`.
2. In `dispatch.rs`, add the channels to `PORTED`, in the order of `channels.json`, and
   route them to `handle`.
3. Add the payload rules in `crates/erp-core/src/validation/`.
4. Wrap changes to more than one row in a transaction.
5. Write to the activity log for every change.
6. Answer expected problems with a stable `code`, not only a message.

## 4. The screen

1. Add the page in `src/renderer/pages/<module>/`.
2. In `src/renderer/router.tsx`, add it to `ROUTES`, and to a section of `SIDEBAR` so
   people can reach it.
3. Put every text in `src/renderer/i18n/modules/<module>.<language>.json`, in all nine
   languages.
4. Use icons from `lucide-react`, never emoji.

## 5. Tests

- `tests/parity/<module>.test.ts`: the channels, including who may call them, wrong input
  and what is in the database afterwards.
- `tests/<module>-page.test.tsx`: the screen.
- Rust unit tests for calculations.

Then run the checks in [CONTRIBUTING.md](../../CONTRIBUTING.md#before-you-open-a-pull-request)
and add a line to the changelog.
