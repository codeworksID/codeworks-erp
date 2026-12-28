/**
 * Pure sales helpers + document template additions: aging buckets,
 * invoice display status, per-customer aging, due dates from terms,
 * company-profile letterhead default, DRAFT watermark / title override.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { businessErrorMessage } from '../src/renderer/lib/businessErrors'
import {
  applyCompanyProfile,
  DEFAULT_TEMPLATE_CONFIG,
  fetchRemoteTemplateConfig,
} from '../src/renderer/lib/documentTemplateConfig'
import { generateDocumentHtml } from '../src/renderer/lib/documentTemplateEngine'
import { intentFromRouteParams } from '../src/renderer/pages/sales/SalesPage'
import {
  addInterval,
  agingBucketOf,
  buildCustomerAging,
  dueDateFromTerms,
  invoiceDisplayStatus,
  isInvoiceOverdue,
} from '../src/renderer/pages/sales/salesData'

const NOW = new Date(2026, 9, 12, 10, 0, 0)
const s = (d: Date) => Math.floor(d.getTime() / 1000)
const daysAgo = (n: number) => s(new Date(2026, 9, 12 - n, 12))

afterEach(() => vi.restoreAllMocks())

describe('salesData', () => {
  it('agingBucketOf uses days past due with current = not yet due', () => {
    expect(agingBucketOf(null, NOW)).toBe('current')
    expect(agingBucketOf(daysAgo(0), NOW)).toBe('current')
    expect(agingBucketOf(daysAgo(-5), NOW)).toBe('current')
    expect(agingBucketOf(daysAgo(1), NOW)).toBe('b0_30')
    expect(agingBucketOf(daysAgo(30), NOW)).toBe('b0_30')
    expect(agingBucketOf(daysAgo(31), NOW)).toBe('b31_60')
    expect(agingBucketOf(daysAgo(75), NOW)).toBe('b61_90')
    expect(agingBucketOf(daysAgo(91), NOW)).toBe('b90Plus')
  })

  const base = {
    status: 'posted' as const,
    total: '100',
    amountPaid: '0',
    balanceDue: '100',
    dueAtUtc: daysAgo(3),
    createdAt: daysAgo(10),
    postedAtUtc: daysAgo(10),
  }

  it('invoiceDisplayStatus derives overdue / partial / paid', () => {
    expect(invoiceDisplayStatus(base, NOW)).toBe('overdue')
    expect(isInvoiceOverdue(base, NOW)).toBe(true)
    expect(invoiceDisplayStatus({ ...base, dueAtUtc: daysAgo(-3) }, NOW)).toBe('posted')
    expect(
      invoiceDisplayStatus(
        { ...base, dueAtUtc: daysAgo(-3), amountPaid: '40', balanceDue: '60' },
        NOW
      )
    ).toBe('partial')
    // Partially paid but past due is still overdue for collection.
    expect(invoiceDisplayStatus({ ...base, amountPaid: '40', balanceDue: '60' }, NOW)).toBe(
      'overdue'
    )
    // Fully credited → nothing left → paid.
    expect(invoiceDisplayStatus({ ...base, balanceDue: '0' }, NOW)).toBe('paid')
    expect(invoiceDisplayStatus({ ...base, status: 'draft' }, NOW)).toBe('draft')
  })

  it('buildCustomerAging groups open invoices per customer in IDR', () => {
    const rows = buildCustomerAging(
      [
        { ...base, customerId: 'a', customerName: 'A' },
        { ...base, customerId: 'a', customerName: 'A', dueAtUtc: daysAgo(-1), balanceDue: '50' },
        {
          ...base,
          customerId: 'b',
          customerName: 'B',
          currencyCode: 'USD',
          fxRateLocked: '16000',
          balanceDue: '10',
          dueAtUtc: daysAgo(100),
        },
        { ...base, customerId: 'c', status: 'draft' as unknown as 'posted' },
      ],
      NOW
    )
    expect(rows.map((r) => r.customerId)).toEqual(['b', 'a'])
    expect(rows[0]?.buckets.b90Plus).toBe('160000.0000')
    expect(rows[1]).toMatchObject({ total: '150.0000', count: 2 })
    expect(rows[1]?.buckets.current).toBe('50.0000')
    expect(rows[1]?.buckets.b0_30).toBe('100.0000')
  })

  it('dueDateFromTerms / addInterval use local calendar days', () => {
    expect(dueDateFromTerms('2026-10-12', 14)).toBe('2026-10-26')
    expect(dueDateFromTerms('2026-10-12', null)).toBe('2026-11-11')
    expect(addInterval('2026-01-31', 'monthly')).toBe('2026-03-03')
    expect(addInterval('2026-10-12', 'weekly')).toBe('2026-10-19')
  })

  it('intentFromRouteParams maps tab/action from the command palette', () => {
    expect(intentFromRouteParams({ tab: 'invoices', action: 'new' })).toEqual({
      tab: 'invoices',
      form: { kind: 'invoice' },
    })
    expect(intentFromRouteParams({ action: 'new' })?.form?.kind).toBe('invoice')
    expect(intentFromRouteParams({ tab: 'creditNotes', action: 'new' })?.newCreditNote).toBe(true)
    expect(intentFromRouteParams({ tab: 'ar' })).toEqual({ tab: 'aging' })
    expect(intentFromRouteParams({ tab: 'bogus' })).toBeNull()
  })
})

describe('businessErrorMessage — new codes', () => {
  const t = (k: string) => k
  it.each([
    ['SALES_NOT_DRAFT', 'errors.notDraft'],
    ['PURCHASING_NOT_DRAFT', 'errors.notDraft'],
    ['SALES_RETURN_QTY_EXCEEDED', 'errors.returnQtyExceeded'],
    ['SALES_INVOICE_HAS_CREDIT_NOTES', 'errors.hasCreditNotes'],
    ['PURCHASING_BILL_HAS_DEBIT_NOTES', 'errors.hasDebitNotes'],
    ['PURCHASING_INSUFFICIENT_STOCK', 'errors.purchasingInsufficientStock'],
    ['SALES_OVERPAYMENT', 'errors.overpayment'],
    ['PURCHASING_OVERPAYMENT', 'errors.overpayment'],
  ])('%s → %s', (code, key) => {
    expect(businessErrorMessage(t, { code, message: 'raw' })).toBe(key)
  })
})

describe('document template — company letterhead, watermark, title', () => {
  const profile = {
    name: 'CV Maju Jaya',
    address: 'Jl. Pemuda 10\nSemarang',
    phone: '024-123',
    email: 'admin@maju.id',
    npwp: '01.234.567.8-901.000',
    logoDataUrl: null,
  }

  it('applyCompanyProfile overlays the profile onto the letterhead', () => {
    const cfg = applyCompanyProfile(DEFAULT_TEMPLATE_CONFIG, profile)
    expect(cfg.company).toMatchObject({
      name: 'CV Maju Jaya',
      addressLine1: 'Jl. Pemuda 10',
      addressLine2: 'Semarang',
      taxId: '01.234.567.8-901.000 (NPWP)',
      logoUrl: null,
    })
    expect(DEFAULT_TEMPLATE_CONFIG.company.name).toBe('')
  })

  it('fetchRemoteTemplateConfig defaults to company:get when no design is saved', async () => {
    ;(window as unknown as { api: unknown }).api = {
      getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
      getCompanyProfile: vi.fn(async () => ({ ok: true, profile })),
    }
    const cfg = await fetchRemoteTemplateConfig()
    expect(cfg.company.name).toBe('CV Maju Jaya')
  })

  it('a saved design wins over the company profile', async () => {
    const saved = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'SAVED' },
    }
    ;(window as unknown as { api: unknown }).api = {
      getSettings: vi.fn(async () => ({
        ok: true,
        settings: [{ key: 'doc_template_config', value: JSON.stringify(saved) }],
      })),
      getCompanyProfile: vi.fn(async () => ({ ok: true, profile })),
    }
    const cfg = await fetchRemoteTemplateConfig()
    expect(cfg.company.name).toBe('SAVED')
  })

  it('a saved design still carrying the legacy demo letterhead prints the company profile', async () => {
    const saved = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: {
        ...DEFAULT_TEMPLATE_CONFIG.company,
        name: 'PT CODEWORKS TEKNOLOGI INDONESIA',
        phone: '+62 (21) 555-0199 / WhatsApp: 0812-3456-7890',
      },
      styling: { ...DEFAULT_TEMPLATE_CONFIG.styling, primaryColor: '#047857' },
    }
    ;(window as unknown as { api: unknown }).api = {
      getSettings: vi.fn(async () => ({
        ok: true,
        settings: [{ key: 'doc_template_config', value: JSON.stringify(saved) }],
      })),
      getCompanyProfile: vi.fn(async () => ({ ok: true, profile })),
    }
    const cfg = await fetchRemoteTemplateConfig()
    expect(cfg.company.name).toBe('CV Maju Jaya')
    expect(cfg.styling.primaryColor).toBe('#047857')
  })

  it('a design with only the name left blank keeps its own letterhead fields', async () => {
    const saved = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, tagline: 'Distributor Resmi' },
    }
    ;(window as unknown as { api: unknown }).api = {
      getSettings: vi.fn(async () => ({
        ok: true,
        settings: [{ key: 'doc_template_config', value: JSON.stringify(saved) }],
      })),
      getCompanyProfile: vi.fn(async () => ({ ok: true, profile })),
    }
    const cfg = await fetchRemoteTemplateConfig()
    expect(cfg.company).toMatchObject({ name: '', tagline: 'Distributor Resmi' })
  })

  it('renders a watermark and a title override (escaped)', () => {
    const html = generateDocumentHtml(
      {
        kind: 'sales_credit_note',
        title: 'NOTA <KREDIT>',
        watermark: 'DRAF',
        documentNumber: 'CN-1',
        date: 1_700_000_000,
        status: 'draft',
        currencyCode: 'IDR',
        party: { name: 'Acme' },
        lines: [],
        subtotal: '0',
        total: '0',
      },
      DEFAULT_TEMPLATE_CONFIG
    )
    expect(html).toContain('NOTA &lt;KREDIT&gt;')
    expect(html).toContain('data-watermark="true"')
    expect(html).toContain('>DRAF<')
  })
})
