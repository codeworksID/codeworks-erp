/**
 * Document language (separate from the app UI language) and the flexible
 * document layout: config normalize/repair, shared schema, engine output
 * (block order, hidden blocks, sides, @page CSS) and the designer UI.
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentPreviewModal } from '../src/renderer/components/document/DocumentPreviewModal'
import { documentStringsFor } from '../src/renderer/components/document/useDocumentStrings'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import {
  DEFAULT_TEMPLATE_CONFIG,
  type DocumentLayoutConfig,
  type InvoiceTemplateConfig,
  localizeTemplateConfig,
  normalizeLayout,
  normalizeTemplateConfig,
  resolveDocumentLocale,
} from '../src/renderer/lib/documentTemplateConfig'
import {
  type DocumentModel,
  documentSheetSize,
  generateDocumentHtml,
  getSampleDocument,
  pageCss,
} from '../src/renderer/lib/documentTemplateEngine'
import { InvoiceDesignerTab } from '../src/renderer/pages/settings/InvoiceDesignerTab'
import {
  DEFAULT_DOCUMENT_LAYOUT,
  invoiceTemplateConfigSchema,
  validateDocTemplateConfigJson,
} from '../src/shared/documentTemplateSchema'

type W = { api?: Record<string, unknown> }

function withLayout(patch: Partial<DocumentLayoutConfig>): InvoiceTemplateConfig {
  return {
    ...DEFAULT_TEMPLATE_CONFIG,
    // The defaults print no bank block; give the layout a payment card to move.
    payment: {
      ...DEFAULT_TEMPLATE_CONFIG.payment,
      bankName: 'Bank Mandiri',
      accountNumber: '1230009876',
      accountHolder: 'PT Contoh',
    },
    layout: { ...DEFAULT_TEMPLATE_CONFIG.layout, ...patch },
  }
}

function sample(): DocumentModel {
  return {
    ...getSampleDocument('sales_invoice'),
    date: new Date(2026, 7, 16),
    dueDate: new Date(2026, 8, 15),
  }
}

/** Order of the `data-doc-block` markers in the generated body. */
function blockOrder(html: string): string[] {
  return [...html.matchAll(/data-doc-block="(\w+)"/g)].map((m) => m[1] ?? '')
}

/** Legacy config as stored before `layout` / `localization` existed. */
function legacyConfig(): Record<string, unknown> {
  const { layout: _l, localization: _z, ...rest } = DEFAULT_TEMPLATE_CONFIG
  return JSON.parse(JSON.stringify(rest)) as Record<string, unknown>
}

describe('normalize: layout & localization', () => {
  it('an old config without the new sections loads with the defaults', () => {
    const cfg = normalizeTemplateConfig(legacyConfig())
    expect(cfg.layout).toEqual(DEFAULT_DOCUMENT_LAYOUT)
    expect(cfg.localization).toEqual({ language: 'app' })
    // Other sections are still taken from the stored value.
    expect(cfg.company.name).toBe(DEFAULT_TEMPLATE_CONFIG.company.name)
  })

  it('repairs a garbage section list: unknown/duplicates dropped, missing appended', () => {
    const l = normalizeLayout({
      sections: ['footer', 'bogus', 'items', 'footer', 42, 'header'],
      hidden: ['items', 'signatures', 'signatures', 'nope'],
      headerTitleSide: 'top',
      partiesSide: 'right',
      totalsPlacement: 'below',
      paperSize: 'A3',
      orientation: 'landscape',
      margins: 'huge',
    })
    expect(l.sections).toEqual(['footer', 'items', 'header', 'parties', 'summary', 'signatures'])
    expect(l.hidden).toEqual(['signatures'])
    expect(l.headerTitleSide).toBe('right')
    expect(l.partiesSide).toBe('right')
    expect(l.totalsPlacement).toBe('below')
    expect(l.paperSize).toBe('A4')
    expect(l.orientation).toBe('landscape')
    expect(l.margins).toBe('normal')
  })

  it('non-object layout / localization fall back to defaults', () => {
    const cfg = normalizeTemplateConfig({
      ...legacyConfig(),
      layout: 'oops',
      localization: { language: 'ko' },
    })
    expect(cfg.layout).toEqual(DEFAULT_DOCUMENT_LAYOUT)
    expect(cfg.localization.language).toBe('app')
    expect(
      normalizeTemplateConfig({ ...legacyConfig(), localization: { language: 'en' } }).localization
        .language
    ).toBe('en')
  })

  it('resolveDocumentLocale: app follows the UI, explicit language wins', () => {
    expect(resolveDocumentLocale('app', 'id')).toBe('id')
    expect(resolveDocumentLocale('app', 'en')).toBe('en')
    expect(resolveDocumentLocale('en', 'id')).toBe('en')
    expect(resolveDocumentLocale('id', 'en')).toBe('id')
    expect(resolveDocumentLocale(undefined, 'en')).toBe('en')
  })
})

describe('shared schema', () => {
  it('accepts the new sections and fills them in for legacy configs', () => {
    expect(invoiceTemplateConfigSchema.safeParse(DEFAULT_TEMPLATE_CONFIG).success).toBe(true)
    const legacy = invoiceTemplateConfigSchema.safeParse(legacyConfig())
    expect(legacy.success).toBe(true)
    expect(legacy.data?.layout).toEqual(DEFAULT_DOCUMENT_LAYOUT)
    expect(legacy.data?.localization).toEqual({ language: 'app' })
    expect(validateDocTemplateConfigJson(JSON.stringify(legacyConfig()))).toBeNull()
    const custom = withLayout({
      sections: ['items', 'header', 'parties', 'summary', 'signatures', 'footer'],
      hidden: ['footer'],
      paperSize: 'Letter',
      orientation: 'landscape',
      margins: 'wide',
      totalsPlacement: 'left',
    })
    expect(validateDocTemplateConfigJson(JSON.stringify(custom))).toBeNull()
  })

  it.each([
    ['unknown paper', { paperSize: 'A3' }],
    ['unknown margin', { margins: '1px; } body { display:none' }],
    [
      'duplicate block',
      { sections: ['items', 'items', 'parties', 'summary', 'signatures', 'footer'] },
    ],
    ['missing block', { sections: ['items', 'parties', 'summary', 'signatures', 'footer'] }],
    ['items hidden', { hidden: ['items'] }],
    ['bad side', { partiesSide: 'center' }],
  ])('rejects %s', (_name, patch) => {
    const cfg = {
      ...DEFAULT_TEMPLATE_CONFIG,
      layout: { ...DEFAULT_TEMPLATE_CONFIG.layout, ...patch },
    }
    expect(validateDocTemplateConfigJson(JSON.stringify(cfg))).toMatch(/layout/)
  })

  it('rejects an unknown document language', () => {
    const cfg = { ...DEFAULT_TEMPLATE_CONFIG, localization: { language: 'ko' } }
    expect(validateDocTemplateConfigJson(JSON.stringify(cfg))).toMatch(/localization/)
  })
})

describe('engine: layout', () => {
  it('default output keeps the original order, sides, A4 portrait and margins', () => {
    const html = generateDocumentHtml(sample(), DEFAULT_TEMPLATE_CONFIG)
    expect(blockOrder(html)).toEqual([
      'header',
      'parties',
      'items',
      'summary',
      'signatures',
      'footer',
    ])
    expect(html).toContain('size: A4 portrait;')
    expect(html).toContain('margin: 12mm 15mm 15mm 15mm;')
    expect(html).toContain('max-width: 820px;')
    expect(html).toContain('<html lang="id">')
    expect(html).toContain('<div class="header-container" data-doc-block="header">')
    expect(html).toContain('<div class="meta-grid" data-doc-block="parties">')
    expect(html).toContain('<div class="bottom-layout" data-doc-block="summary">')
  })

  it('output order follows layout.sections', () => {
    const sections = ['items', 'footer', 'summary', 'header', 'signatures', 'parties'] as const
    const html = generateDocumentHtml(sample(), withLayout({ sections: [...sections] }))
    expect(blockOrder(html)).toEqual([...sections])
  })

  it('hidden blocks are absent; items cannot be hidden', () => {
    const cfg = {
      ...withLayout({}),
      layout: { ...DEFAULT_TEMPLATE_CONFIG.layout, hidden: ['header', 'footer', 'items'] },
    } as unknown as InvoiceTemplateConfig
    const html = generateDocumentHtml(sample(), cfg)
    expect(blockOrder(html)).toEqual(['parties', 'items', 'summary', 'signatures'])
    expect(html).not.toContain(DEFAULT_TEMPLATE_CONFIG.terms.footerNote)
    expect(html).not.toContain('class="company-name"')
  })

  it('existing toggles still work (signatures disabled → no signatures block)', () => {
    const cfg = {
      ...DEFAULT_TEMPLATE_CONFIG,
      signatures: { ...DEFAULT_TEMPLATE_CONFIG.signatures, enabled: false },
    }
    expect(blockOrder(generateDocumentHtml(sample(), cfg))).not.toContain('signatures')
  })

  it('header: title block on the left mirrors the columns', () => {
    const html = generateDocumentHtml(sample(), withLayout({ headerTitleSide: 'left' }))
    const title = html.indexOf('class="doc-title-main"')
    const company = html.indexOf('class="company-name"')
    expect(title).toBeGreaterThan(-1)
    expect(title).toBeLessThan(company)
    expect(html).toContain('header-title-start')
    expect(html).toContain('header-company-end')
    const def = generateDocumentHtml(sample(), DEFAULT_TEMPLATE_CONFIG)
    expect(def.indexOf('class="company-name"')).toBeLessThan(def.indexOf('class="doc-title-main"'))
  })

  it('parties: party box on the right swaps the grid columns', () => {
    const html = generateDocumentHtml(sample(), withLayout({ partiesSide: 'right' }))
    expect(html).toContain('meta-grid meta-grid-reversed')
    expect(html.indexOf('Detail Dokumen</div>')).toBeLessThan(html.indexOf('class="party-name"'))
  })

  it('summary: totals left / below', () => {
    const left = generateDocumentHtml(sample(), withLayout({ totalsPlacement: 'left' }))
    expect(left).toContain('bottom-layout bottom-layout-reversed')
    expect(left.indexOf('<div class="totals-card">')).toBeLessThan(
      left.indexOf('<div class="info-card payment-card">')
    )
    const below = generateDocumentHtml(sample(), withLayout({ totalsPlacement: 'below' }))
    expect(below).toContain('bottom-layout bottom-layout-stacked')
    expect(below.indexOf('<div class="info-card payment-card">')).toBeLessThan(
      below.indexOf('<div class="totals-card">')
    )
  })

  it.each([
    ['A4', 'portrait', 'normal', 'size: A4 portrait;', '12mm 15mm 15mm 15mm', 820, 1160],
    ['A4', 'landscape', 'narrow', 'size: A4 landscape;', '8mm 8mm 10mm 8mm', 1160, 820],
    ['Letter', 'portrait', 'wide', 'size: letter portrait;', '20mm 25mm 22mm 25mm', 843, 1091],
    ['Letter', 'landscape', 'normal', 'size: letter landscape;', '12mm 15mm 15mm 15mm', 1091, 843],
    ['Legal', 'portrait', 'narrow', 'size: legal portrait;', '8mm 8mm 10mm 8mm', 843, 1389],
    ['Legal', 'landscape', 'wide', 'size: legal landscape;', '20mm 25mm 22mm 25mm', 1389, 843],
    ['A5', 'portrait', 'normal', 'size: A5 portrait;', '12mm 15mm 15mm 15mm', 578, 820],
    ['A5', 'landscape', 'wide', 'size: A5 landscape;', '20mm 25mm 22mm 25mm', 820, 578],
  ] as const)(
    '@page for %s %s / %s margins',
    (paperSize, orientation, margins, size, margin, w, h) => {
      const layout = { ...DEFAULT_DOCUMENT_LAYOUT, paperSize, orientation, margins }
      const css = pageCss(layout)
      expect(css).toContain(size)
      expect(css).toContain(`margin: ${margin};`)
      expect(documentSheetSize(layout)).toEqual({ width: w, height: h })
      const html = generateDocumentHtml(sample(), withLayout({ paperSize, orientation, margins }))
      expect(html).toContain(size)
      expect(html).toContain(`max-width: ${w}px;`)
    }
  )

  it('never emits raw config strings into CSS', () => {
    const evil = {
      ...DEFAULT_TEMPLATE_CONFIG,
      layout: {
        ...DEFAULT_TEMPLATE_CONFIG.layout,
        paperSize: 'A4; } body { background:url(x) }',
        margins: '0; } * { display:none',
      },
    } as unknown as InvoiceTemplateConfig
    const html = generateDocumentHtml(sample(), evil)
    expect(html).not.toContain('url(x)')
    expect(html).not.toContain('display:none')
    expect(html).toContain('size: A4 portrait;')
  })
})

describe('engine & captions: document language', () => {
  it('document language overrides captions, default labels, dates and numbers', () => {
    const cfg: InvoiceTemplateConfig = {
      ...DEFAULT_TEMPLATE_CONFIG,
      localization: { language: 'en' },
    }
    const docLocale = resolveDocumentLocale(cfg.localization.language, 'id')
    const html = generateDocumentHtml(
      sample(),
      localizeTemplateConfig(cfg, docLocale),
      documentStringsFor(docLocale),
      docLocale
    )
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('SALES INVOICE')
    expect(html).not.toContain('FAKTUR PENJUALAN')
    expect(html).toContain('Document Details')
    expect(html).toContain('Grand Total')
    expect(html).toContain('16 Aug 2026')
    expect(html).toContain('Rp 72,150,000')
  })

  it('Indonesian stays the default (long month, id grouping)', () => {
    const html = generateDocumentHtml(sample(), DEFAULT_TEMPLATE_CONFIG)
    expect(html).toContain('16 Agustus 2026')
    expect(html).toContain('Rp 72.150.000')
    expect(html).toContain('Total Akhir')
  })

  it('without an explicit locale the engine uses the template setting', () => {
    const html = generateDocumentHtml(sample(), {
      ...DEFAULT_TEMPLATE_CONFIG,
      localization: { language: 'en' },
    })
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('16 Aug 2026')
  })

  it('documentStringsFor resolves per locale', () => {
    expect(documentStringsFor('en').grandTotal).toBe('Grand Total')
    expect(documentStringsFor('id').grandTotal).toBe('Total Akhir')
  })
})

describe('UI', () => {
  beforeEach(() => {
    window.localStorage.clear()
    ;(window as unknown as W).api = {
      getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
      reportsPrint: vi.fn(async () => ({ ok: true })),
      reportsToPdf: vi.fn(async () => ({ ok: true, path: 'x.pdf' })),
    }
  })
  afterEach(() => {
    delete (window as unknown as W).api
    vi.restoreAllMocks()
  })

  it('preview modal prints in the document language, not the UI language', () => {
    render(
      <LocaleProvider initialLocale="id">
        <DocumentPreviewModal
          open
          onOpenChange={() => {}}
          document={sample()}
          customConfig={{
            ...DEFAULT_TEMPLATE_CONFIG,
            localization: { language: 'en' },
            layout: { ...DEFAULT_TEMPLATE_CONFIG.layout, orientation: 'landscape' },
          }}
        />
      </LocaleProvider>
    )
    const iframe = screen.getByTestId('document-preview-iframe')
    const doc = iframe.getAttribute('srcdoc') ?? ''
    expect(doc).toContain('<html lang="en">')
    expect(doc).toContain('SALES INVOICE')
    expect(doc).toContain('Grand Total')
    expect((iframe as HTMLIFrameElement).style.width).toBe('1160px')
  })

  it('designer: form values and preview follow the document language, not the UI', () => {
    window.localStorage.setItem(
      'erp_doc_template_config_v1',
      JSON.stringify({ ...DEFAULT_TEMPLATE_CONFIG, localization: { language: 'en' } })
    )
    render(
      <LocaleProvider initialLocale="id">
        <InvoiceDesignerTab />
      </LocaleProvider>
    )
    fireEvent.click(screen.getByText('Judul & Kolom'))
    expect(screen.getByDisplayValue('SALES INVOICE')).toBeInTheDocument()
    expect(screen.getByTestId('doc-designer-language')).toHaveTextContent('English')
    const doc = screen.getByTestId('doc-designer-preview-iframe').getAttribute('srcdoc') ?? ''
    expect(doc).toContain('<html lang="en">')
    expect(doc).toContain('Grand Total')
  })

  it('designer: move / hide blocks update the live preview; reset layout restores defaults', () => {
    render(
      <LocaleProvider initialLocale="en">
        <InvoiceDesignerTab />
      </LocaleProvider>
    )
    const preview = () =>
      screen.getByTestId('doc-designer-preview-iframe').getAttribute('srcdoc') ?? ''
    fireEvent.click(screen.getByTestId('doc-designer-tab-layout'))
    expect(blockOrder(preview())).toEqual([
      'header',
      'parties',
      'items',
      'summary',
      'signatures',
      'footer',
    ])

    const items = screen.getByTestId('doc-layout-block-items')
    fireEvent.click(within(items).getByRole('button', { name: /move items table up/i }))
    expect(blockOrder(preview()).slice(0, 3)).toEqual(['header', 'items', 'parties'])

    const header = screen.getByTestId('doc-layout-block-header')
    expect(within(header).getByRole('button', { name: /move .* up/i })).toBeDisabled()
    fireEvent.click(within(header).getByRole('checkbox', { name: /show header/i }))
    expect(blockOrder(preview())).not.toContain('header')
    expect(within(items).queryByRole('checkbox')).toBeNull()

    fireEvent.click(screen.getByTestId('doc-designer-reset-layout'))
    expect(blockOrder(preview())).toEqual([
      'header',
      'parties',
      'items',
      'summary',
      'signatures',
      'footer',
    ])
  })
})
