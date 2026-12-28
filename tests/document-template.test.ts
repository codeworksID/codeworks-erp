import { describe, expect, it } from 'vitest'
import { settingRuleFor } from '../src/main/settings/allowlist'
import {
  DEFAULT_TEMPLATE_CONFIG,
  type InvoiceTemplateConfig,
  normalizeTemplateConfig,
  THEME_PRESETS,
} from '../src/renderer/lib/documentTemplateConfig'
import {
  DEFAULT_DOCUMENT_STRINGS,
  type DocumentModel,
  formatCurrency,
  generateDocumentHtml,
  getSampleDocument,
} from '../src/renderer/lib/documentTemplateEngine'
import { fitWithin } from '../src/renderer/lib/imageResize'
import { validateDocTemplateConfigJson } from '../src/shared/documentTemplateSchema'

describe('Document Template System & PDF Maker', () => {
  it('has valid default template configuration', () => {
    expect(DEFAULT_TEMPLATE_CONFIG.company.name).toBe('')
    expect(DEFAULT_TEMPLATE_CONFIG.styling.theme).toBe('modern')
    expect(DEFAULT_TEMPLATE_CONFIG.payment.enabled).toBe(true)
    expect(DEFAULT_TEMPLATE_CONFIG.signatures.enabled).toBe(true)
    expect(THEME_PRESETS.modern.primaryColor).toBe('#0f172a')
    expect(THEME_PRESETS.corporate.primaryColor).toBe('#1e40af')
  })

  it('generates sample documents for all kinds', () => {
    const invoice = getSampleDocument('sales_invoice')
    const quote = getSampleDocument('sales_quote')
    const bill = getSampleDocument('vendor_bill')
    const po = getSampleDocument('purchase_order')

    expect(invoice.kind).toBe('sales_invoice')
    expect(quote.kind).toBe('sales_quote')
    expect(bill.kind).toBe('vendor_bill')
    expect(po.kind).toBe('purchase_order')
  })

  it('generates valid printable HTML with company branding and line items', () => {
    const sample = getSampleDocument('sales_invoice')
    const config: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'PT Maju Bersama' },
      payment: {
        ...DEFAULT_TEMPLATE_CONFIG.payment,
        bankName: 'Bank Mandiri',
        accountNumber: '1230009876',
        accountHolder: 'PT Maju Bersama',
      },
      signatures: { ...DEFAULT_TEMPLATE_CONFIG.signatures, rightSignerName: 'Budi Santoso' },
    }
    const html = generateDocumentHtml(sample, config)

    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('PT Maju Bersama')
    expect(html).toContain(sample.documentNumber)
    expect(html).toContain(sample.party.name)
    expect(html).toContain('Informasi Pembayaran / Rekening Bank')
    expect(html).toContain('Bank Mandiri')
    expect(html).toContain('1230009876')
    expect(html).toContain('Budi Santoso')
  })

  it('the defaults print no vendor identity and no bank block', () => {
    const html = generateDocumentHtml(getSampleDocument('sales_invoice'), DEFAULT_TEMPLATE_CONFIG)
    expect(html).not.toMatch(/codeworks/i)
    expect(html).not.toContain('883-092-1188')
    expect(html).not.toContain('Informasi Pembayaran / Rekening Bank')
  })

  it('normalizeTemplateConfig scrubs the legacy demo letterhead, bank and signer', () => {
    const legacy = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: {
        ...DEFAULT_TEMPLATE_CONFIG.company,
        name: 'PT CODEWORKS TEKNOLOGI INDONESIA',
        email: 'billing@codeworks.co.id',
        taxId: '01.234.567.8-012.000 (NPWP)',
      },
      payment: {
        ...DEFAULT_TEMPLATE_CONFIG.payment,
        bankName: 'BCA (Bank Central Asia)',
        accountNumber: '883-092-1188',
        accountHolder: 'PT CODEWORKS TEKNOLOGI ID',
        branch: 'KCP Sudirman Jakarta',
      },
      signatures: {
        ...DEFAULT_TEMPLATE_CONFIG.signatures,
        rightSignerName: 'Finance Department',
        rightSignerRole: 'PT CODEWORKS TEKNOLOGI ID',
      },
      styling: { ...DEFAULT_TEMPLATE_CONFIG.styling, primaryColor: '#047857' },
    }
    const cfg = normalizeTemplateConfig(legacy)
    expect(cfg.company).toEqual(DEFAULT_TEMPLATE_CONFIG.company)
    expect(cfg.payment).toMatchObject({ bankName: '', accountNumber: '', accountHolder: '' })
    expect(cfg.signatures).toMatchObject({
      rightSignerName: DEFAULT_TEMPLATE_CONFIG.signatures.rightSignerName,
      rightSignerRole: '',
    })
    // The user's own choices survive.
    expect(cfg.styling.primaryColor).toBe('#047857')

    // A partly edited legacy design: the user's own name stays, demo fields go.
    const partial = normalizeTemplateConfig({
      company: {
        name: 'CV Sinar Abadi',
        phone: '+62 (21) 555-0199 / WhatsApp: 0812-3456-7890',
        email: 'billing@codeworks.co.id',
      },
      payment: { bankName: 'BCA (Bank Central Asia)', accountNumber: '5550001111' },
    })
    expect(partial.company).toMatchObject({ name: 'CV Sinar Abadi', phone: '', email: '' })
    expect(partial.payment.bankName).toBe('BCA (Bank Central Asia)')

    // A real company with the demo name but none of the demo-only values is untouched.
    const real = normalizeTemplateConfig({
      company: {
        name: 'PT CODEWORKS TEKNOLOGI INDONESIA',
        tagline: 'Software ERP',
        email: 'billing@codeworks.co.id',
      },
    })
    expect(real.company).toMatchObject({
      name: 'PT CODEWORKS TEKNOLOGI INDONESIA',
      tagline: 'Software ERP',
      email: 'billing@codeworks.co.id',
    })

    // A user's own BCA account is kept.
    const own = normalizeTemplateConfig({
      payment: { bankName: 'BCA (Bank Central Asia)', accountNumber: '5550001111' },
    })
    expect(own.payment).toMatchObject({
      bankName: 'BCA (Bank Central Asia)',
      accountNumber: '5550001111',
    })
  })

  it('renders custom company logo when provided', () => {
    const customConfig: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: {
        ...DEFAULT_TEMPLATE_CONFIG.company,
        logoUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      },
    }

    const sample = getSampleDocument('sales_invoice')
    const html = generateDocumentHtml(sample, customConfig)

    expect(html).toContain('class="company-logo"')
    expect(html).toContain(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    )
  })

  it('escapes HTML to prevent script injection in user-supplied fields', () => {
    const maliciousDoc: DocumentModel = {
      kind: 'sales_invoice',
      documentNumber: 'INV-<script>alert(1)</script>',
      date: new Date(),
      status: 'posted',
      currencyCode: 'IDR',
      party: {
        name: 'Attacker <img src=x onerror=alert(1)>',
      },
      lines: [
        {
          id: '1',
          name: 'Item <b>bold</b>',
          qty: 1,
          unitPrice: 1000,
          lineTotal: 1000,
        },
      ],
      subtotal: 1000,
      total: 1000,
    }

    const html = generateDocumentHtml(maliciousDoc, DEFAULT_TEMPLATE_CONFIG)
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })
})

describe('Template injection hardening', () => {
  const sample = getSampleDocument('sales_invoice')
  const withCompany = (
    patch: Partial<InvoiceTemplateConfig['company']>
  ): InvoiceTemplateConfig => ({
    ...DEFAULT_TEMPLATE_CONFIG,
    company: { ...DEFAULT_TEMPLATE_CONFIG.company, ...patch },
  })

  it('drops a logo that breaks out of the src attribute', () => {
    const html = generateDocumentHtml(sample, withCompany({ logoUrl: 'x" onerror="alert(1)' }))
    expect(html).not.toContain('onerror')
    expect(html).not.toContain('class="company-logo"')
  })

  it('rejects javascript:, svg and remote image URLs', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'https://evil.example/logo.png',
      'data:image/png;base64,AAAA"><script>alert(1)</script>',
    ]) {
      const html = generateDocumentHtml(sample, withCompany({ logoUrl: url }))
      expect(html).not.toContain('class="company-logo"')
      expect(html).not.toContain('<script>alert(1)</script>')
    }
  })

  it('drops an unsafe stamp image', () => {
    const cfg: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      signatures: { ...DEFAULT_TEMPLATE_CONFIG.signatures, stampUrl: "x' onload='alert(1)" },
    }
    const html = generateDocumentHtml(sample, cfg)
    expect(html).not.toContain('onload')
    expect(html).not.toContain('class="stamp-img"')
  })

  it('ignores a CSS-injection primary color and falls back to the default', () => {
    const cfg: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      styling: {
        ...DEFAULT_TEMPLATE_CONFIG.styling,
        primaryColor: 'red;}</style><script>alert(1)</script><style>',
      },
    }
    const html = generateDocumentHtml(sample, cfg)
    expect(html).not.toContain('</style><script>')
    expect(html).not.toContain('red;}')
    expect(html).toContain(DEFAULT_TEMPLATE_CONFIG.styling.primaryColor)
  })

  it('escapes quotes in text fields', () => {
    const html = generateDocumentHtml(
      sample,
      withCompany({ name: '"><img src=x onerror=alert(1)>', tagline: "'><svg onload=alert(1)>" })
    )
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<svg onload')
    expect(html).toContain('&quot;&gt;&lt;img')
    expect(html).toContain('&#39;&gt;&lt;svg')
  })

  it('normalizeTemplateConfig strips unsafe values from a tampered stored config', () => {
    const tampered = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, logoUrl: 'javascript:alert(1)', name: 'ACME' },
      styling: { ...DEFAULT_TEMPLATE_CONFIG.styling, primaryColor: 'expression(alert(1))' },
      extra: '<script>',
    }
    const cfg = normalizeTemplateConfig(tampered)
    expect(cfg.company.logoUrl).toBeNull()
    expect(cfg.company.name).toBe('ACME')
    expect(cfg.styling.primaryColor).toBe(DEFAULT_TEMPLATE_CONFIG.styling.primaryColor)
    expect((cfg as unknown as Record<string, unknown>).extra).toBeUndefined()
  })

  it('normalizeTemplateConfig merges legacy partial configs over defaults', () => {
    const cfg = normalizeTemplateConfig({ company: { name: 'Legacy Co' } })
    expect(cfg.company.name).toBe('Legacy Co')
    expect(cfg.payment.bankName).toBe(DEFAULT_TEMPLATE_CONFIG.payment.bankName)
    expect(normalizeTemplateConfig('garbage')).toEqual(DEFAULT_TEMPLATE_CONFIG)
  })

  it('validateDocTemplateConfigJson enforces schema and size cap', () => {
    expect(validateDocTemplateConfigJson(JSON.stringify(DEFAULT_TEMPLATE_CONFIG))).toBeNull()
    expect(validateDocTemplateConfigJson('{not json')).not.toBeNull()
    const badColor = {
      ...DEFAULT_TEMPLATE_CONFIG,
      styling: { ...DEFAULT_TEMPLATE_CONFIG.styling, primaryColor: 'red' },
    }
    expect(validateDocTemplateConfigJson(JSON.stringify(badColor))).toMatch(/primaryColor/)
    const badLogo = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: {
        ...DEFAULT_TEMPLATE_CONFIG.company,
        logoUrl: 'data:text/html;base64,PHNjcmlwdD4=',
      },
    }
    expect(validateDocTemplateConfigJson(JSON.stringify(badLogo))).toMatch(/logoUrl/)
    expect(validateDocTemplateConfigJson('x'.repeat(1_000_001))).toMatch(/exceeds/)
  })
})

describe('settings allow-list entry for doc_template_config', () => {
  it('is admin-only and validates with the shared schema', () => {
    const rule = settingRuleFor('doc_template_config')
    expect(rule?.role).toBe('admin')
    expect(rule?.validate?.(JSON.stringify(DEFAULT_TEMPLATE_CONFIG))).toBeNull()
    const evil = {
      ...DEFAULT_TEMPLATE_CONFIG,
      styling: { ...DEFAULT_TEMPLATE_CONFIG.styling, primaryColor: '#000;}</style><script>' },
    }
    expect(rule?.validate?.(JSON.stringify(evil))).not.toBeNull()
  })

  it('accepts a config carrying a ~300KB logo (larger than the old 256KB cap)', () => {
    const cfg = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: {
        ...DEFAULT_TEMPLATE_CONFIG.company,
        logoUrl: `data:image/jpeg;base64,${'A'.repeat(400_000)}`,
      },
    }
    expect(settingRuleFor('doc_template_config')?.validate?.(JSON.stringify(cfg))).toBeNull()
  })
})

describe('Printing correctness', () => {
  it('shows the tax total row even when the tax column is hidden', () => {
    const cfg: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      columns: { ...DEFAULT_TEMPLATE_CONFIG.columns, showTaxColumn: false },
    }
    const html = generateDocumentHtml(getSampleDocument('sales_invoice'), cfg)
    expect(html).toContain('Pajak (PPN)')
    expect(html).toContain('Rp 7.150.000')
  })

  it('includes page-break CSS for rows, totals and signatures', () => {
    const html = generateDocumentHtml(getSampleDocument('sales_invoice'), DEFAULT_TEMPLATE_CONFIG)
    expect(html).toContain('thead { display: table-header-group; }')
    expect(html).toMatch(
      /tr, \.totals-card, \.signatures-section, \.bottom-layout \{ break-inside: avoid/
    )
  })

  it('treats "0.0000" amounts as zero (no paid / balance / tax rows)', () => {
    const doc: DocumentModel = {
      ...getSampleDocument('sales_invoice'),
      amountPaid: '0.0000',
      balanceDue: '0.0000',
      taxAmount: '0.0000',
    }
    const html = generateDocumentHtml(doc, DEFAULT_TEMPLATE_CONFIG)
    expect(html).not.toContain('Sudah Dibayar')
    expect(html).not.toContain('Sisa Tagihan')
    expect(html).not.toContain('Pajak (PPN)')
  })

  it('formatCurrency never prints -0 and uses id-ID grouping consistently', () => {
    expect(formatCurrency('-0.0001', 'IDR')).toBe('Rp 0')
    expect(formatCurrency('-0', 'IDR')).toBe('Rp 0')
    expect(formatCurrency('0.0000', 'IDR')).toBe('Rp 0')
    expect(formatCurrency('1234567.5', 'IDR')).toBe('Rp 1.234.568')
    expect(formatCurrency('1234.5', 'USD')).toBe('USD 1.234,50')
    expect(formatCurrency('-1500', 'IDR')).toBe('-Rp 1.500')
    expect(formatCurrency('not-a-number', 'IDR')).toBe('Rp 0')
  })

  it('accepts translated fixed captions', () => {
    const html = generateDocumentHtml(getSampleDocument('sales_invoice'), DEFAULT_TEMPLATE_CONFIG, {
      ...DEFAULT_DOCUMENT_STRINGS,
      grandTotal: 'Grand Total',
    })
    expect(html).toContain('Grand Total')
    expect(html).not.toContain('Total Akhir')
  })

  it('a typical invoice with ~300KB logo + stamp stays under the 2MB print cap', () => {
    const logo = `data:image/png;base64,${'A'.repeat(400_000)}`
    const cfg: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, logoUrl: logo },
      signatures: { ...DEFAULT_TEMPLATE_CONFIG.signatures, stampUrl: logo },
    }
    const html = generateDocumentHtml(getSampleDocument('sales_invoice'), cfg)
    expect(html).toContain('class="company-logo"')
    expect(html.length).toBeLessThan(2_000_000)
  })
})

describe('fitWithin (logo downscale)', () => {
  it('fits the long side to the max and never upscales', () => {
    expect(fitWithin(1200, 600, 600)).toEqual({ width: 600, height: 300 })
    expect(fitWithin(300, 900, 600)).toEqual({ width: 200, height: 600 })
    expect(fitWithin(100, 50, 600)).toEqual({ width: 100, height: 50 })
  })
})

describe('foreign-currency documents print the rate and IDR equivalents', () => {
  const usdDoc = (): DocumentModel => ({
    ...getSampleDocument('sales_invoice'),
    currencyCode: 'USD',
    subtotal: '200.0000',
    taxAmount: '22.0000',
    total: '222.0000',
    amountPaid: '0',
    balanceDue: '222.0000',
    fx: {
      rate: '16000',
      baseCurrency: 'IDR',
      totalBase: '3552000.0000',
      taxAmountBase: '352000.0000',
    },
  })

  it('prints Kurs, PPN (IDR) and Total (IDR) under the totals', () => {
    const html = generateDocumentHtml(usdDoc(), DEFAULT_TEMPLATE_CONFIG)
    expect(html).toContain('Kurs')
    expect(html).toContain('1 USD = Rp 16.000')
    expect(html).toContain('PPN (IDR)')
    expect(html).toContain('Rp 352.000')
    expect(html).toContain('Total (IDR)')
    expect(html).toContain('Rp 3.552.000')
  })

  it('derives IDR values from the rate when main did not send them', () => {
    const doc = usdDoc()
    doc.fx = { rate: '16000', baseCurrency: 'IDR' }
    const html = generateDocumentHtml(doc, DEFAULT_TEMPLATE_CONFIG)
    expect(html).toContain('Rp 3.552.000')
  })

  it('prints no FX block for IDR documents or unusable rates', () => {
    const idr = generateDocumentHtml(getSampleDocument('sales_invoice'), DEFAULT_TEMPLATE_CONFIG)
    expect(idr).not.toContain('Total (IDR)')
    const bad = usdDoc()
    bad.fx = { rate: 'abc', baseCurrency: 'IDR' }
    expect(generateDocumentHtml(bad, DEFAULT_TEMPLATE_CONFIG)).not.toContain('Total (IDR)')
  })
})
