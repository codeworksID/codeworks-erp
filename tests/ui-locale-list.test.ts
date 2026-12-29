import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { UI_LOCALES } from '../src/shared/locales'

it('the Rust core keeps the same list of UI languages', () => {
  const rust = readFileSync(join(__dirname, '../crates/erp-core/src/ui_locale.rs'), 'utf8')
  const list = /UI_LOCALES: \[&str; \d+\] = \[([^\]]*)\]/.exec(rust)?.[1] ?? ''
  expect([...list.matchAll(/"(\w+)"/g)].map((m) => m[1])).toEqual([...UI_LOCALES])
})
