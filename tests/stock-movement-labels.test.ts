import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { toEpoch } from '../src/renderer/pages/commerce/kit'
import { movementTypeLabel } from '../src/renderer/pages/inventory/inventoryShared'

const t = (key: string, vars?: Record<string, unknown>) =>
  key === 'inventory.move.voided' ? `void ${vars?.label}` : `[${key}]`

function rustFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return rustFiles(path)
    return name.endsWith('.rs') ? [path] : []
  })
}

/** Every `ref_type` the core gives a stock movement. */
function movementRefTypes(): string[] {
  const found = new Set<string>()
  for (const file of rustFiles(resolve('crates/erp-core/src'))) {
    const source = readFileSync(file, 'utf8')
    for (const block of source.matchAll(/StockMoveInput \{([\s\S]*?)lot_allocation/g)) {
      const refType = /ref_type: Some\("(\w+)"/.exec(block[1] ?? '')?.[1]
      if (refType) found.add(refType)
    }
  }
  return [...found].sort()
}

describe('stock movement labels', () => {
  it('names every kind of movement the core writes', () => {
    const kinds = movementRefTypes()
    expect(kinds).toEqual(
      expect.arrayContaining([
        'delivery_order',
        'goods_receipt',
        'project_cost_void',
        'sales_invoice',
        'stock_adjustment',
        'stock_transfer',
        'vendor_bill',
        'work_order',
      ])
    )
    for (const kind of kinds) {
      const label = movementTypeLabel(t, kind)
      expect(label, kind).toMatch(/^(void )?\[inventory\.move\.\w+\]$/)
      expect(label, kind).not.toContain('move.other')
      expect(label.startsWith('void'), kind).toBe(kind.endsWith('_void'))
    }
  })

  it('never shows an internal name', () => {
    expect(movementTypeLabel(t, 'something_new')).toBe('[inventory.move.other]')
    expect(movementTypeLabel(t, null)).toBe('[inventory.move.manual]')
  })
})

describe('toEpoch', () => {
  it('sends the local midnight of the picked day', () => {
    expect(toEpoch('2026-12-29')).toBe(new Date(2026, 11, 29).getTime() / 1000)
    expect(toEpoch('')).toBeNaN()
  })
})
