/**
 * Parity — settings:get / settings:set and company:get / company:update.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - settings:get returns every row ordered by key, values as stored;
 *   - settings:set: the allow-list (unknown keys, admin-only keys, every
 *     validator), the session actor (never the payload),
 *     "unchanged" writes nothing, null clears, audit before/after;
 *   - company:get defaults and company:update: replace (no merge),
 *     validation of name/email/NPWP/NITKU/logo, admin-only, audited
 *     through the `company.profile` settings row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const EMPTY_PROFILE = {
  name: '',
  address: '',
  phone: '',
  email: '',
  npwp: '',
  nitku: '',
  logoDataUrl: null,
}

/** A complete, valid document-template config (the app's defaults, shortened labels). */
const TEMPLATE = {
  version: 1,
  company: {
    name: '',
    tagline: '',
    addressLine1: '',
    addressLine2: '',
    phone: '',
    email: '',
    website: '',
    taxId: '',
    logoUrl: null,
  },
  styling: {
    theme: 'modern',
    primaryColor: '#0f172a',
    fontFamily: 'sans',
    logoPosition: 'left',
    logoSize: 'md',
    showBorder: true,
  },
  labels: {
    salesInvoiceTitle: 'FAKTUR',
    salesQuoteTitle: 'PENAWARAN',
    salesOrderTitle: 'PESANAN',
    vendorBillTitle: 'TAGIHAN',
    purchaseOrderTitle: 'PO',
    paymentReceiptTitle: 'BUKTI',
    invoiceNumberLabel: 'Nomor',
    dateLabel: 'Tanggal',
    dueDateLabel: 'Jatuh Tempo',
    poNumberLabel: 'Ref',
    customerLabel: 'Kepada',
    supplierLabel: 'Pemasok',
  },
  columns: {
    showItemCode: true,
    showTaxColumn: true,
    showUnitPrice: true,
    showQuantity: true,
    showItemNotes: true,
  },
  payment: {
    enabled: true,
    bankName: '',
    accountNumber: '',
    accountHolder: '',
    branch: '',
    paymentInstructions: '',
  },
  signatures: {
    enabled: true,
    leftTitle: '',
    leftSignerName: '',
    leftSignerRole: '',
    rightTitle: '',
    rightSignerName: '',
    rightSignerRole: '',
    stampUrl: null,
  },
  terms: { termsAndConditions: '', footerNote: '' },
  layout: {
    sections: ['header', 'parties', 'items', 'summary', 'signatures', 'footer'],
    hidden: [],
    headerTitleSide: 'right',
    partiesSide: 'left',
    totalsPlacement: 'right',
    paperSize: 'A4',
    orientation: 'portrait',
    margins: 'normal',
  },
  localization: { language: 'app' },
}

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

describe.each(BACKENDS)('settings and company ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('settings:get', () => {
    it('returns every stored row ordered by key, null values included', async () => {
      await backend.exec(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)',
        ['zeta', 'z', 5, 'alpha', null, 7, 'locale', 'id', 9]
      )
      const res = await backend.invoke('settings:get', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        settings: [
          { key: 'alpha', value: null, updatedAt: 7 },
          { key: 'locale', value: 'id', updatedAt: 9 },
          { key: 'zeta', value: 'z', updatedAt: 5 },
        ],
      })
    })

    it('returns an empty list on a fresh install', async () => {
      expect(await backend.invoke('settings:get', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        settings: [],
      })
    })
  })

  describe('settings:set', () => {
    it('stores a value with the session user, ignoring a payload actor, and audits it', async () => {
      const res = await backend.invoke(
        'settings:set',
        { key: 'display_currency', value: 'USD', actorUserId: rootId },
        STAFF_WINDOW
      )
      expect(res).toEqual({ ok: true, changed: true })
      expect(
        await backend.sql('SELECT key, value, updated_at, updated_by_user_id FROM settings')
      ).toEqual([
        { key: 'display_currency', value: 'USD', updated_at: T0, updated_by_user_id: staffId },
      ])
      const audit = await backend.sql(
        "SELECT actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = 'settings'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: staffId,
          entity: 'settings',
          entity_id: 'display_currency',
          action: 'update',
          before_json: '{"value":null}',
          after_json: '{"value":"USD"}',
          ts_utc: T0,
        },
      ])
    })

    it('reports changed:false and writes nothing when the value is the same', async () => {
      await backend.invoke('settings:set', { key: 'locale', value: 'en' }, STAFF_WINDOW)
      await backend.setNow(T0 + 50)
      const again = await backend.invoke(
        'settings:set',
        { key: 'locale', value: 'en' },
        STAFF_WINDOW
      )
      expect(again).toEqual({ ok: true, changed: false })
      expect(await backend.sql('SELECT updated_at FROM settings')).toEqual([{ updated_at: T0 }])
      const n = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'settings'"
      )
      expect(n[0]?.n).toBe(1)
    })

    it('updates an existing value and audits before/after', async () => {
      await backend.invoke('settings:set', { key: 'locale', value: 'en' }, STAFF_WINDOW)
      await backend.setNow(T0 + 9)
      expect(
        await backend.invoke('settings:set', { key: 'locale', value: 'id' }, ADMIN_WINDOW)
      ).toEqual({ ok: true, changed: true })
      expect(
        await backend.sql('SELECT value, updated_at, updated_by_user_id FROM settings')
      ).toEqual([{ value: 'id', updated_at: T0 + 9, updated_by_user_id: rootId }])
      const last = await backend.sql<{ before_json: string; after_json: string }>(
        "SELECT before_json, after_json FROM audit_log WHERE entity = 'settings' ORDER BY rowid DESC LIMIT 1"
      )
      expect(last).toEqual([{ before_json: '{"value":"en"}', after_json: '{"value":"id"}' }])
    })

    it('null clears a stored value; null for a missing key writes nothing', async () => {
      expect(
        await backend.invoke('settings:set', { key: 'locale', value: null }, STAFF_WINDOW)
      ).toEqual({
        ok: true,
        changed: false,
      })
      expect(await backend.sql('SELECT * FROM settings')).toEqual([])
      await backend.invoke('settings:set', { key: 'locale', value: 'en' }, STAFF_WINDOW)
      expect(
        await backend.invoke('settings:set', { key: 'locale', value: null }, STAFF_WINDOW)
      ).toEqual({
        ok: true,
        changed: true,
      })
      expect(await backend.sql('SELECT key, value FROM settings')).toEqual([
        { key: 'locale', value: null },
      ])
    })

    it('rejects a key outside the allow-list and writes nothing', async () => {
      const res = await backend.invoke(
        'settings:set',
        { key: 'evil_key', value: '1' },
        ADMIN_WINDOW
      )
      expect(res).toEqual({
        ok: false,
        reason: 'UNKNOWN_KEY',
        message: 'Unknown setting "evil_key"',
      })
      for (const key of ['company.profile', 'sequence.config.customer', 'auth.auto_login.x']) {
        const r = await backend.invoke('settings:set', { key, value: '1' }, ADMIN_WINDOW)
        expect(r, key).toMatchObject({ ok: false, reason: 'UNKNOWN_KEY' })
      }
      expect(await backend.sql('SELECT * FROM settings')).toEqual([])
    })

    it('keeps admin-only keys for admins, even when clearing them', async () => {
      for (const [key, value] of [
        ['auth.auto_login', '0'],
        ['pos.tax_rate', '11'],
        ['modules.disabled', '[]'],
        ['sequence.invoice.next', '5'],
        ['doc_template_config', null],
        ['auth.auto_login', null],
      ] as const) {
        const res = await backend.invoke('settings:set', { key, value }, STAFF_WINDOW)
        expect(res, `${key}=${value}`).toEqual({
          ok: false,
          reason: 'FORBIDDEN',
          message: `Not allowed to change "${key}"`,
        })
      }
      expect(await backend.sql('SELECT * FROM settings')).toEqual([])
      expect(
        await backend.invoke('settings:set', { key: 'auth.auto_login', value: '0' }, ADMIN_WINDOW)
      ).toEqual({ ok: true, changed: true })
    })

    it('validates every value rule', async () => {
      const cases: Array<[string, string, string]> = [
        ['display_currency', 'usd', 'must be a 3-letter currency code'],
        ['display_currency', 'USDX', 'must be a 3-letter currency code'],
        ['locale', 'ko', 'unsupported locale'],
        ['print.method', 'pdf', "must be 'system' or 'dialog'"],
        ['onboarding.checklist_dismissed', 'yes', "must be '0' or '1'"],
        ['onboarding.tour_seen.sales-page_1', '2', "must be '0' or '1'"],
        ['pos.tax_rate', '101', 'must be a percentage from 0 to 100'],
        ['auth.auto_login', 'true', "must be '0' or '1'"],
        ['modules.disabled', 'pos', 'must be a JSON array of module ids'],
        ['modules.disabled', '{"a":1}', 'must be a JSON array of module ids'],
        ['modules.disabled', '["pos","nope"]', 'unknown module id'],
        ['modules.disabled', '[1]', 'unknown module id'],
        ['sequence.invoice.pattern', 'x'.repeat(201), 'value too long'],
        ['doc_template_config', '{not json', 'doc_template_config is not valid JSON'],
      ]
      for (const [key, value, message] of cases) {
        const res = await backend.invoke('settings:set', { key, value }, ADMIN_WINDOW)
        expect(res, `${key}=${value.slice(0, 20)}`).toEqual({
          ok: false,
          reason: 'INVALID_VALUE',
          message,
        })
      }
      const tooBig = await backend.invoke(
        'settings:set',
        { key: 'doc_template_config', value: 'x'.repeat(1_000_001) },
        ADMIN_WINDOW
      )
      expect(tooBig).toEqual({
        ok: false,
        reason: 'INVALID_VALUE',
        message: 'doc_template_config exceeds 1000000 characters',
      })
      const badShape = await backend.invoke(
        'settings:set',
        { key: 'doc_template_config', value: '{"company":1}' },
        ADMIN_WINDOW
      )
      expect(badShape).toMatchObject({ ok: false, reason: 'INVALID_VALUE' })
      expect(String(badShape.message)).toMatch(/^doc_template_config invalid at /)
      expect(await backend.sql('SELECT * FROM settings')).toEqual([])
    })

    it('accepts every valid value of each rule', async () => {
      const ok: Array<[string, string, number]> = [
        ['display_currency', 'EUR', STAFF_WINDOW],
        ['locale', 'id', STAFF_WINDOW],
        ['print.method', 'dialog', STAFF_WINDOW],
        ['onboarding.checklist_dismissed', '1', STAFF_WINDOW],
        ['onboarding.tour_seen.Sales-Page_1', '1', STAFF_WINDOW],
        ['pos.tax_rate', '12', ADMIN_WINDOW],
        ['auth.auto_login', '1', ADMIN_WINDOW],
        ['modules.disabled', '[]', ADMIN_WINDOW],
        ['sequence.sales_invoice.pattern', 'INV-[0-999]', ADMIN_WINDOW],
        ['sequence.sales_invoice.next', '42', ADMIN_WINDOW],
      ]
      for (const [key, value, window] of ok) {
        const res = await backend.invoke('settings:set', { key, value }, window)
        expect(res, key).toEqual({ ok: true, changed: true })
      }
    })

    it('hides and shows modules', async () => {
      expect(
        await backend.invoke(
          'settings:set',
          { key: 'modules.disabled', value: '["pos"]' },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: true, changed: true })
      expect(
        await backend.invoke('settings:set', { key: 'modules.disabled', value: '[]' }, ADMIN_WINDOW)
      ).toEqual({ ok: true, changed: true })
      expect(
        await backend.invoke(
          'settings:set',
          { key: 'modules.disabled', value: '["pos","payroll"]' },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: true, changed: true })
    })

    it('saves a document design and validates the whole config', async () => {
      const valid = JSON.stringify(TEMPLATE)
      // Clearing a design that was never saved changes nothing.
      expect(
        await backend.invoke(
          'settings:set',
          { key: 'doc_template_config', value: null },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: true, changed: false })
      expect(
        await backend.invoke(
          'settings:set',
          { key: 'doc_template_config', value: valid },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: true, changed: true })
      const { layout: _layout, localization: _localization, ...withoutOptional } = TEMPLATE
      expect(
        await backend.invoke(
          'settings:set',
          { key: 'doc_template_config', value: JSON.stringify(withoutOptional) },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: true, changed: true })

      const bad: Array<[unknown, string]> = [
        [
          { ...TEMPLATE, styling: { ...TEMPLATE.styling, primaryColor: 'red' } },
          'doc_template_config invalid at styling.primaryColor: color must be #rrggbb',
        ],
        [
          { ...TEMPLATE, company: { ...TEMPLATE.company, logoUrl: 'https://x/y.png' } },
          'doc_template_config invalid at company.logoUrl: image must be a base64 png/jpeg/webp data URL',
        ],
        [
          {
            ...TEMPLATE,
            signatures: { ...TEMPLATE.signatures, stampUrl: 'data:image/gif;base64,AAAA' },
          },
          'doc_template_config invalid at signatures.stampUrl: image must be a base64 png/jpeg/webp data URL',
        ],
        [
          {
            ...TEMPLATE,
            layout: {
              ...TEMPLATE.layout,
              sections: ['header', 'header', 'items', 'summary', 'signatures', 'footer'],
            },
          },
          'doc_template_config invalid at layout.sections: sections must list every block exactly once',
        ],
        [
          { ...TEMPLATE, layout: { ...TEMPLATE.layout, hidden: ['footer', 'footer'] } },
          'doc_template_config invalid at layout.hidden: hidden must not repeat a block',
        ],
      ]
      for (const [config, message] of bad) {
        const res = await backend.invoke(
          'settings:set',
          { key: 'doc_template_config', value: JSON.stringify(config) },
          ADMIN_WINDOW
        )
        expect(res, message).toEqual({ ok: false, reason: 'INVALID_VALUE', message })
      }
      // Other shape errors: the path is fixed, the reason text after it is free.
      const shapes: Array<[unknown, string]> = [
        [{ ...TEMPLATE, styling: { ...TEMPLATE.styling, theme: 'neon' } }, 'styling.theme'],
        [
          { ...TEMPLATE, columns: { ...TEMPLATE.columns, showQuantity: 'yes' } },
          'columns.showQuantity',
        ],
        [
          { ...TEMPLATE, labels: { ...TEMPLATE.labels, dateLabel: 'd'.repeat(121) } },
          'labels.dateLabel',
        ],
        [{ ...TEMPLATE, version: -1 }, 'version'],
        [{ ...TEMPLATE, terms: undefined }, 'terms'],
      ]
      for (const [config, path] of shapes) {
        const res = await backend.invoke(
          'settings:set',
          { key: 'doc_template_config', value: JSON.stringify(config) },
          ADMIN_WINDOW
        )
        expect(res, path).toMatchObject({ ok: false, reason: 'INVALID_VALUE' })
        expect(String(res.message), path).toMatch(
          new RegExp(`^doc_template_config invalid at ${path.replace('.', '\\.')}: .+`)
        )
      }
      const stored = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'doc_template_config'"
      )
      expect(stored).toEqual([{ value: JSON.stringify(withoutOptional) }])
    })

    it('validates request shape before anything else', async () => {
      for (const payload of [
        { key: '', value: 'x' },
        { key: 'k'.repeat(121), value: 'x' },
        { key: 'locale' },
      ]) {
        const res = await backend.invoke('settings:set', payload, STAFF_WINDOW)
        expect(res, JSON.stringify(payload).slice(0, 30)).toMatchObject({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })
  })

  describe('company', () => {
    it('returns the empty profile until one is saved', async () => {
      expect(await backend.invoke('company:get', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        profile: EMPTY_PROFILE,
      })
    })

    it('ignores a damaged stored profile', async () => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('company.profile', '{bad', 1)"
      )
      expect(await backend.invoke('company:get', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        profile: EMPTY_PROFILE,
      })
      await backend.exec(
        'UPDATE settings SET value = \'{"name":"X","email":"not-an-email"}\' WHERE key = \'company.profile\''
      )
      expect(await backend.invoke('company:get', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        profile: EMPTY_PROFILE,
      })
    })

    it('saves the whole profile (trimmed name and email), audits it, and reads it back', async () => {
      const res = await backend.invoke(
        'company:update',
        {
          name: '  PT Maju Jaya  ',
          address: ' Jl. Sudirman 1 ',
          phone: '021-555',
          email: '  halo@majujaya.co.id ',
          npwp: '01.234.567.8-901.000',
          nitku: '000001',
          logoDataUrl: PNG,
        },
        ADMIN_WINDOW
      )
      const profile = {
        name: 'PT Maju Jaya',
        address: ' Jl. Sudirman 1 ',
        phone: '021-555',
        email: 'halo@majujaya.co.id',
        npwp: '01.234.567.8-901.000',
        nitku: '000001',
        logoDataUrl: PNG,
      }
      expect(res).toEqual({ ok: true, profile })
      expect(await backend.invoke('company:get', {}, STAFF_WINDOW)).toEqual({ ok: true, profile })
      const row = await backend.sql<{ value: string; updated_by_user_id: string }>(
        "SELECT value, updated_by_user_id FROM settings WHERE key = 'company.profile'"
      )
      expect(row).toEqual([{ value: JSON.stringify(profile), updated_by_user_id: rootId }])
      const audit = await backend.sql<{
        actor_user_id: string
        entity_id: string
        before_json: string
        after_json: string
      }>(
        "SELECT actor_user_id, entity_id, before_json, after_json FROM audit_log WHERE entity = 'settings'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: rootId,
          entity_id: 'company.profile',
          before_json: '{"value":null}',
          after_json: JSON.stringify({ value: JSON.stringify(profile) }),
        },
      ])
    })

    it('replaces instead of merging, and fills omitted optional fields with defaults', async () => {
      await backend.invoke(
        'company:update',
        {
          name: 'A',
          address: 'B',
          phone: 'C',
          email: '',
          npwp: '',
          nitku: '123456',
          logoDataUrl: PNG,
        },
        ADMIN_WINDOW
      )
      const res = await backend.invoke(
        'company:update',
        { name: 'A2', address: '', phone: '', email: '', npwp: '' },
        ADMIN_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        profile: { ...EMPTY_PROFILE, name: 'A2' },
      })
    })

    it('saving the same profile twice audits once', async () => {
      const p = { name: 'Same', address: '', phone: '', email: '', npwp: '' }
      await backend.invoke('company:update', p, ADMIN_WINDOW)
      await backend.invoke('company:update', p, ADMIN_WINDOW)
      const n = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'settings'"
      )
      expect(n[0]?.n).toBe(1)
    })

    it('accepts both NPWP lengths (15 and 16 digits, with separators or spaces)', async () => {
      for (const npwp of [
        '012345678901000',
        '0123456789012345',
        '01.234.567.8-901.000',
        '0123 4567 8901 2345',
      ]) {
        const res = await backend.invoke(
          'company:update',
          { name: 'N', address: '', phone: '', email: '', npwp },
          ADMIN_WINDOW
        )
        expect(res.ok, npwp).toBe(true)
      }
    })

    it('rejects invalid fields and writes nothing', async () => {
      const base = { name: 'N', address: '', phone: '', email: '', npwp: '' }
      const bad: Array<[string, Record<string, unknown>]> = [
        ['email', { ...base, email: 'not-an-email' }],
        ['email dotdot', { ...base, email: 'a..b@x.co' }],
        ['email leading dot', { ...base, email: '.a@x.co' }],
        ['email short tld', { ...base, email: 'a@x.c' }],
        ['npwp letters', { ...base, npwp: '01A' }],
        ['npwp 14 digits', { ...base, npwp: '01234567890123' }],
        ['npwp 17 digits', { ...base, npwp: '01234567890123456' }],
        ['nitku 5 digits', { ...base, nitku: '12345' }],
        ['logo gif', { ...base, logoDataUrl: 'data:image/gif;base64,AAAA' }],
        ['logo too big', { ...base, logoDataUrl: `data:image/png;base64,${'A'.repeat(420_001)}` }],
        ['name too long', { ...base, name: 'n'.repeat(201) }],
        ['address too long', { ...base, address: 'a'.repeat(1001) }],
        ['phone too long', { ...base, phone: 'p'.repeat(61) }],
        ['missing address', { name: 'N', phone: '', email: '', npwp: '' }],
      ]
      for (const [label, payload] of bad) {
        const res = await backend.invoke('company:update', payload, ADMIN_WINDOW)
        expect(res, label).toMatchObject({ ok: false, code: 'IPC_VALIDATION_FAILED' })
      }
      expect(await backend.sql("SELECT * FROM settings WHERE key = 'company.profile'")).toEqual([])
    })

    it('is admin-only to change and open to every signed-in user to read', async () => {
      const res = await backend.invoke(
        'company:update',
        { name: 'N', address: '', phone: '', email: '', npwp: '' },
        STAFF_WINDOW
      )
      expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect((await backend.invoke('company:get', {}, STAFF_WINDOW)).ok).toBe(true)
      expect((await backend.invoke('company:get', {}, 9)).code).toBe('UNAUTHENTICATED')
    })
  })
})
