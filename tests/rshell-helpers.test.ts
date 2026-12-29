/**
 * Pure helpers behind the accounting journal links, the journal form
 * validation, audit readability and trash restore messages.
 */
import { describe, expect, it } from 'vitest'
import { MESSAGES } from '../src/renderer/i18n/catalog'
import { createFormatters } from '../src/renderer/lib/format'
import {
  emptyJournalDraft,
  entryTimestamp,
  journalProblem,
  journalTotals,
} from '../src/renderer/pages/accounting/JournalEntryForm'
import {
  parseMemoDocNumber,
  paymentTarget,
  refKind,
  refKindLabelKey,
  refRoute,
} from '../src/renderer/pages/accounting/journalRefs'
import { diffSnapshots, formatAuditValue } from '../src/renderer/pages/audit/auditDiff'
import {
  describeSnapshot,
  ENTITY_LABEL_KEYS,
  entityLabel,
  entityRoute,
  humanize,
} from '../src/renderer/pages/audit/entityLabels'
import { restoreErrorMessage } from '../src/renderer/pages/trash/RecentlyDeletedPage'

const id = MESSAGES.id
const t = (key: string, vars?: Record<string, string | number>) => {
  let s = id[key] ?? key
  for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v))
  return s
}

describe('journalRefs', () => {
  it('folds void suffixes and legacy aliases', () => {
    expect(refKind(null)).toBe('manual')
    expect(refKind('sales_invoice_void')).toBe('sales_invoice')
    expect(refKind('invoice')).toBe('sales_invoice')
    expect(refKind('payment_made')).toBe('payment_made')
    expect(refKind('weird')).toBe('other')
  })
  it('maps kinds to detail routes; payments resolve via their document', () => {
    expect(refRoute('vendor_bill')).toBe('billDetail')
    expect(refRoute('sales_credit_note')).toBe('creditNoteDetail')
    expect(refRoute('stock_adjustment')).toBeNull()
    expect(paymentTarget('payment_received')).toEqual({ route: 'invoiceDetail', entity: 'invoice' })
  })
  it('parses document numbers from system memos', () => {
    expect(parseMemoDocNumber('Sales invoice INV-001/2026')).toBe('INV-001/2026')
    expect(parseMemoDocNumber('Void vendor bill BILL-9')).toBe('BILL-9')
    expect(parseMemoDocNumber('Payment for invoice INV-3')).toBe('INV-3')
    expect(parseMemoDocNumber('Saldo awal')).toBeNull()
  })
  it('every kind has a translated label', () => {
    for (const k of [
      'sales_invoice',
      'vendor_bill',
      'sales_credit_note',
      'purchase_debit_note',
      'payment_received',
      'payment_made',
      'stock_adjustment',
      'stock_transfer',
      'sales_order',
      'sales_quote',
      'purchase_order',
      'manual',
      'other',
    ] as const) {
      expect(MESSAGES.id[refKindLabelKey(k)], k).toBeTruthy()
      expect(MESSAGES.en[refKindLabelKey(k)], k).toBeTruthy()
    }
  })
})

describe('journal form validation', () => {
  const base = () => {
    const d = emptyJournalDraft(new Date(2026, 9, 12))
    return { ...d, memo: 'Saldo awal' }
  }
  it('reports the first problem, null when valid', () => {
    const d = base()
    expect(journalProblem({ ...d, memo: '' })).toBe('accounting.form.problem.memo')
    const [a, b] = d.lines as [(typeof d.lines)[0], (typeof d.lines)[0]]
    expect(journalProblem({ ...d, lines: [{ ...a, debit: '100' }, b] })).toBe(
      'accounting.form.problem.account'
    )
    const ok = {
      ...d,
      lines: [
        { ...a, accountId: 'x', debit: '100' },
        { ...b, accountId: 'y', credit: '100' },
      ],
    }
    expect(journalProblem(ok)).toBeNull()
    expect(
      journalProblem({
        ...ok,
        lines: [ok.lines[0] as typeof a, { ...b, accountId: 'y', credit: '99.99' }],
      })
    ).toBe('accounting.form.problem.unbalanced')
    expect(
      journalProblem({
        ...ok,
        lines: [{ ...a, accountId: 'x', debit: '5', credit: '5' }, ok.lines[1] as typeof b],
      })
    ).toBe('accounting.form.problem.bothSides')
  })
  it('totals are decimal-exact', () => {
    const d = base()
    const [a, b] = d.lines as [(typeof d.lines)[0], (typeof d.lines)[0]]
    const tot = journalTotals([
      { ...a, debit: '0.1' },
      { ...b, debit: '0.2' },
      { ...a, key: 'z', credit: '0.3' },
    ])
    expect(tot.balanced).toBe(true)
    expect(tot.debit.toFixed()).toBe('0.3')
  })
  it('fresh drafts never share line objects', () => {
    const a = emptyJournalDraft()
    const b = emptyJournalDraft()
    expect(a.lines[0]).not.toBe(b.lines[0])
    expect(a.lines[0]?.key).not.toBe(b.lines[0]?.key)
  })
  it('entryTimestamp keeps an edit date, otherwise sends local midnight', () => {
    const now = new Date(2026, 9, 12, 15, 30)
    expect(entryTimestamp('2026-10-12', null, now)).toBe(
      Math.floor(new Date(2026, 9, 12).getTime() / 1000)
    )
    const midnight = Math.floor(new Date(2026, 0, 5).getTime() / 1000)
    expect(entryTimestamp('2026-01-05', null, now)).toBe(midnight)
    const ts = Math.floor(new Date(2025, 5, 1, 9).getTime() / 1000)
    const editing = {
      id: 'e',
      tsUtc: ts,
      memo: 'm',
      refType: null,
      refId: null,
      postedByUserId: null,
      createdAt: 1,
      lines: [],
    }
    expect(entryTimestamp('2025-06-01', editing, now)).toBe(ts)
  })
})

describe('audit readability', () => {
  it('entity labels and routes', () => {
    expect(entityLabel('sales_invoice', t)).toBe('Faktur Penjualan')
    expect(entityLabel('mystery_thing', t)).toBe('Mystery thing')
    expect(entityRoute('vendor_bill')).toBe('billDetail')
    expect(entityRoute('users')).toBeNull()
    for (const k of ENTITY_LABEL_KEYS) {
      expect(MESSAGES.id[`audit.entity.${k}`], k).toBeTruthy()
      expect(MESSAGES.en[`audit.entity.${k}`], k).toBeTruthy()
    }
    expect(humanize('documentNumber')).toBe('Document number')
  })
  it('describeSnapshot prefers document numbers, then code — name', () => {
    expect(describeSnapshot({ documentNumber: 'INV-1', customerName: 'PT A' })).toBe('INV-1 · PT A')
    expect(describeSnapshot({ code: 'C-1', name: 'PT B' })).toBe('C-1 · PT B')
    expect(describeSnapshot({ username: 'alice' })).toBe('alice')
    expect(describeSnapshot({ id: 'x' })).toBeNull()
  })
  it('diffSnapshots flags changed fields and hides bookkeeping columns', () => {
    const rows = diffSnapshots(
      { status: 'draft', total: '1', updatedAt: 1 },
      { status: 'posted', total: '1', updatedAt: 2 }
    )
    expect(rows.map((r) => [r.key, r.changed])).toEqual([
      ['status', true],
      ['total', false],
    ])
  })
  it('formats values for people', () => {
    const f = createFormatters('id')
    expect(formatAuditValue('isActive', true, t, f)).toBe('Ya')
    expect(formatAuditValue('total', '1500000.0000', t, f)).toBe('1.500.000')
    expect(formatAuditValue('lines', [1, 2], t, f)).toContain('baris')
    expect(formatAuditValue('status', 'paid', t, f)).toBe(MESSAGES.id['status.paid'])
  })
})

describe('trash restore messages', () => {
  it('maps backend errors to plain Indonesian', () => {
    expect(restoreErrorMessage(t, 'restore_conflict: x')).toMatch(/Kode yang sama/)
    expect(restoreErrorMessage(t, 'restore_party_deleted: x')).toMatch(/Pelanggan atau pemasok/)
    expect(restoreErrorMessage(t, 'accounting_period_closed: 2026-01-01')).toBe(
      MESSAGES.id['errors.periodClosed']
    )
  })
})
