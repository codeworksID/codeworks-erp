/**
 * First-run seed helpers (plan todo 11).
 *
 * `seedCurrencies(db)` inserts the two V1 currencies (USD + IDR)
 * idempotently. It is called from the boot path in `src/main/index.ts`
 * (after migrations) AND from tests, so it must never duplicate rows.
 *
 * `fx_rates` is intentionally NOT seeded here — an empty ledger is the
 * correct initial state; the admin triggers the first refresh manually
 * (see `src/main/fx/rates.ts`).
 */
import type Database from 'better-sqlite3'

/** The two currencies V1 ships with: (code, name, symbol). */
const CURRENCIES: ReadonlyArray<{ code: string; name: string; symbol: string }> = [
  { code: 'USD', name: 'United States Dollar', symbol: '$' },
  { code: 'IDR', name: 'Indonesian Rupiah', symbol: 'Rp' },
]

/**
 * Insert the V1 currency dictionary if absent. Idempotent via
 * `INSERT OR IGNORE`. Returns the number of rows actually inserted
 * (2 on a fresh DB, 0 on every subsequent call).
 */
export function seedCurrencies(db: Database.Database): number {
  const stmt = db.prepare('INSERT OR IGNORE INTO currencies (code, name, symbol) VALUES (?, ?, ?)')
  let inserted = 0
  for (const c of CURRENCIES) {
    inserted += stmt.run(c.code, c.name, c.symbol).changes
  }
  return inserted
}
