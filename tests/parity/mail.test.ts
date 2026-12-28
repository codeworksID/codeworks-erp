/**
 * Parity — emailing documents through the built-in SMTP settings (plan
 * e-invoicing, D6-D7).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port. Nothing
 * reaches a network: mail-kit.ts records every message at the shell seam,
 * fakes the PDF renderer and the secure storage (see that file).
 *
 * Covered:
 *   - mail:status / getSettings / setSettings: empty state, the sealed
 *     password (never returned, never audited), keep / clear, insecure
 *     authentication, no secure storage, admin only;
 *   - mail:test: not configured, the message, transport failure with the
 *     password scrubbed, an unreadable password;
 *   - mail:send: PDF + UBL attachments, the log row, every document type
 *     and its sendable rule, every refusal and what it writes (nothing, or
 *     one failed log row), error text scrubbing and truncation;
 *   - mail:listLog order;
 *   - validation of every payload and the sign-in gate on all six channels.
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_ONLY,
  auditOf,
  CN1,
  CUST,
  count,
  DE_CONFIG,
  expectInvalid,
  GUEST_WINDOW,
  guard,
  INV1,
  INV1_FIXTURE,
  insertInvoice,
  MAIL_CHANNELS,
  ok,
  seedDeWorld,
} from './einvoice-kit'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  FAKE_PDF,
  installMailFakes,
  resetMailFakes,
  sealedHex,
  sentMails,
  setMailSealing,
  sha256,
} from './mail-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('mail'))

const NANOID = /^[A-Za-z0-9_-]{21}$/
const PW = 's3cret-Pa55'

const SMTP = {
  enabled: true,
  host: 'smtp.example.test',
  port: 587,
  security: 'starttls',
  username: 'erp@kita.example',
  password: PW,
  fromAddress: 'billing@kita.example',
  fromName: 'Kita GmbH',
  replyTo: 'ar@kita.example',
}

const SETTINGS = {
  enabled: true,
  host: 'smtp.example.test',
  port: 587,
  security: 'starttls',
  username: 'erp@kita.example',
  passwordStored: true,
  fromAddress: 'billing@kita.example',
  fromName: 'Kita GmbH',
  replyTo: 'ar@kita.example',
  updatedAt: T0,
}

const SETTINGS_KEYS = [
  'enabled',
  'host',
  'port',
  'security',
  'username',
  'passwordStored',
  'fromAddress',
  'fromName',
  'replyTo',
  'updatedAt',
]

const LOG_KEYS = [
  'id',
  'documentType',
  'documentId',
  'to',
  'cc',
  'subject',
  'attachments',
  'status',
  'error',
  'sentByUserId',
  'sentByUsername',
  'createdAt',
]

/** The transport fields every recorded message of the SMTP settings above carries. */
const ENVELOPE = {
  host: 'smtp.example.test',
  port: 587,
  security: 'starttls',
  username: 'erp@kita.example',
  password: PW,
  fromAddress: 'billing@kita.example',
  fromName: 'Kita GmbH',
  replyTo: 'ar@kita.example',
}

const PDF_ATTACHMENT = (filename: string) => ({
  filename,
  contentType: 'application/pdf',
  size: FAKE_PDF.length,
  sha256: sha256(FAKE_PDF),
})

const SEND = {
  documentType: 'sales_invoice',
  documentId: INV1,
  to: ['ap@muster.example'],
  cc: ['boss@muster.example'],
  subject: 'Invoice INV/2027/001',
  body: 'Dear customer,\nplease find the invoice attached.',
  html: '<h1>Invoice INV/2027/001</h1>',
}

describe.each(BACKENDS)('email ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await startWithHost(backend, 'mail')
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
    await installMailFakes(backend)
  })

  afterEach(async () => {
    await resetMailFakes(backend)
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function storedSealed(): Promise<string | null> {
    const rows = await backend.sql<{ p: string | null }>(
      'SELECT password_sealed AS p FROM mail_settings'
    )
    return rows[0]?.p ?? null
  }

  async function logRows() {
    return backend.sql<{ status: string; error: string | null; document_id: string }>(
      'SELECT status, error, document_id FROM mail_log ORDER BY rowid'
    )
  }

  // ── settings ───────────────────────────────────────────────────────────

  describe('mail:status, mail:getSettings and mail:setSettings', () => {
    it('reports nothing set up yet', async () => {
      expect(await call('mail:status', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        configured: false,
        enabled: false,
        fromAddress: null,
      })
      expect(await call('mail:getSettings', {})).toEqual({ ok: true, settings: null })
    })

    it('saves the settings with the password sealed, never returned and never audited', async () => {
      const res = await call('mail:setSettings', SMTP)
      expect(res).toEqual({ ok: true, settings: SETTINGS })
      expect(Object.keys(res.settings as object)).toEqual(SETTINGS_KEYS)
      expect(await call('mail:getSettings', {})).toEqual({ ok: true, settings: SETTINGS })
      expect(await storedSealed()).toBe(sealedHex(PW))
      expect(await call('mail:status', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        configured: true,
        enabled: true,
        fromAddress: 'billing@kita.example',
      })
      const audit = await auditOf(backend, 'mail_settings')
      expect(audit).toEqual([
        {
          entityId: '1',
          action: 'save',
          before: null,
          after: { ...SETTINGS, passwordChanged: true },
        },
      ])
      const auditText = JSON.stringify(
        await backend.sql('SELECT before_json, after_json FROM audit_log')
      )
      expect(auditText).not.toContain(PW)
      expect(auditText).not.toContain(sealedHex(PW))
    })

    it('keeps the password when it is left out and clears it with an empty string', async () => {
      await ok(backend, 'mail:setSettings', SMTP)
      const { password: _omit, ...withoutPassword } = SMTP
      const kept = await call('mail:setSettings', {
        ...withoutPassword,
        port: 465,
        security: 'ssl',
      })
      expect(kept).toEqual({ ok: true, settings: { ...SETTINGS, port: 465, security: 'ssl' } })
      expect(await storedSealed()).toBe(sealedHex(PW))
      const cleared = await call('mail:setSettings', { ...SMTP, password: '' })
      expect(cleared).toEqual({ ok: true, settings: { ...SETTINGS, passwordStored: false } })
      expect(await storedSealed()).toBeNull()
      const audit = await auditOf(backend, 'mail_settings')
      expect(audit.map((a) => (a.after as { passwordChanged: boolean }).passwordChanged)).toEqual([
        true,
        false,
        true,
      ])
      expect(await count(backend, 'mail_settings')).toBe(1)
    })

    it('drops the stored password when the host or the username changes', async () => {
      await ok(backend, 'mail:setSettings', SMTP)
      const { password: _omit, ...withoutPassword } = SMTP
      const moved = await call('mail:setSettings', {
        ...withoutPassword,
        host: 'smtp2.example.test',
      })
      expect(moved).toEqual({
        ok: true,
        settings: { ...SETTINGS, host: 'smtp2.example.test', passwordStored: false },
      })
      expect(await storedSealed()).toBeNull()
      await ok(backend, 'mail:setSettings', SMTP)
      const renamed = await call('mail:setSettings', {
        ...withoutPassword,
        username: 'other@kita.example',
      })
      expect((renamed.settings as { passwordStored: boolean }).passwordStored).toBe(false)
      expect(await storedSealed()).toBeNull()
      const audit = await auditOf(backend, 'mail_settings')
      expect(audit.map((a) => (a.after as { passwordChanged: boolean }).passwordChanged)).toEqual([
        true,
        true,
        true,
        true,
      ])
    })

    it('refuses credentials over an unencrypted connection', async () => {
      const res = await call('mail:setSettings', { ...SMTP, security: 'none', port: 25 })
      expect(res).toEqual({
        ok: false,
        code: 'MAIL_INSECURE_AUTH',
        message: 'mail_insecure_auth',
      })
      expect(await count(backend, 'mail_settings')).toBe(0)
      // A local relay without a login is allowed.
      const relay = await call('mail:setSettings', {
        ...SMTP,
        security: 'none',
        port: 25,
        username: null,
        password: '',
      })
      expect(relay).toEqual({
        ok: true,
        settings: {
          ...SETTINGS,
          security: 'none',
          port: 25,
          username: null,
          passwordStored: false,
        },
      })
    })

    it('refuses a password when secure storage is not available', async () => {
      await setMailSealing(backend, false)
      expect(await call('mail:setSettings', SMTP)).toEqual({
        ok: false,
        code: 'MAIL_SECURE_STORAGE_UNAVAILABLE',
        message: 'mail_secure_storage_unavailable',
      })
      expect(await count(backend, 'mail_settings')).toBe(0)
      expect((await auditOf(backend, 'mail_settings')).length).toBe(0)
      const { password: _omit, ...withoutPassword } = SMTP
      expect((await call('mail:setSettings', withoutPassword)).ok).toBe(true)
    })

    it('is admin-only except the status', async () => {
      for (const channel of ADMIN_ONLY.filter((c) => c.startsWith('mail:'))) {
        expect(guard(await call(channel, {}, STAFF_WINDOW)), channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
        })
      }
      expect((await call('mail:status', {}, STAFF_WINDOW)).ok).toBe(true)
    })

    it('validates the payload and writes nothing', async () => {
      await expectInvalid(backend, 'mail:setSettings', [
        {},
        { ...SMTP, enabled: 'yes' },
        { ...SMTP, host: '' },
        { ...SMTP, host: 'smtp example.test' },
        { ...SMTP, host: `${'a'.repeat(254)}` },
        { ...SMTP, port: 0 },
        { ...SMTP, port: 65536 },
        { ...SMTP, port: 25.5 },
        { ...SMTP, security: 'tls' },
        { ...SMTP, username: '' },
        { ...SMTP, username: 'a\nb' },
        { ...SMTP, password: 'x'.repeat(513) },
        { ...SMTP, fromAddress: 'not-an-address' },
        { ...SMTP, fromAddress: 'a@b.example\r\nBcc: x@y.example' },
        { ...SMTP, fromName: 'Kita\r\nBcc: x@y.example' },
        { ...SMTP, fromName: 'x'.repeat(101) },
        { ...SMTP, replyTo: 'nope' },
      ])
      expect(await count(backend, 'mail_settings')).toBe(0)
    })
  })

  // ── test message ───────────────────────────────────────────────────────

  describe('mail:test', () => {
    it('needs saved settings', async () => {
      expect(await call('mail:test', { to: 'me@kita.example' })).toEqual({
        ok: false,
        code: 'MAIL_NOT_CONFIGURED',
        message: 'mail_not_configured',
      })
      expect(await sentMails(backend)).toEqual([])
    })

    it('sends the test message with the saved settings, even while sending is off', async () => {
      await ok(backend, 'mail:setSettings', { ...SMTP, enabled: false })
      expect(await call('mail:test', { to: 'me@kita.example' })).toEqual({ ok: true })
      expect(await sentMails(backend)).toEqual([
        {
          ...ENVELOPE,
          to: ['me@kita.example'],
          cc: [],
          subject: 'ERP test message',
          text: 'Email sending is set up correctly.',
          attachments: [],
        },
      ])
      expect(await count(backend, 'mail_log')).toBe(0)
    })

    it('scrubs the password from a transport error', async () => {
      await ok(backend, 'mail:setSettings', SMTP)
      await installMailFakes(backend, { error: `535 auth failed for ${PW}` })
      const res = await call('mail:test', { to: 'me@kita.example' })
      expect(res).toEqual({
        ok: false,
        code: 'MAIL_SEND_FAILED',
        message: 'mail_send_failed: 535 auth failed for ***',
      })
    })

    it('reports a password this PC cannot unseal', async () => {
      await ok(backend, 'mail:setSettings', SMTP)
      await setMailSealing(backend, false)
      expect(await call('mail:test', { to: 'me@kita.example' })).toEqual({
        ok: false,
        code: 'MAIL_PASSWORD_UNREADABLE',
        message: 'mail_password_unreadable',
      })
      expect(await sentMails(backend)).toEqual([])
    })

    it('validates the payload', async () => {
      await expectInvalid(backend, 'mail:test', [
        {},
        { to: '' },
        { to: 'x' },
        { to: 'a@b.example\nc' },
      ])
    })
  })

  // ── sending documents ──────────────────────────────────────────────────

  describe('mail:send and mail:listLog', () => {
    beforeEach(async () => {
      await seedDeWorld(backend)
      await ok(backend, 'mail:setSettings', SMTP)
      await backend.exec(
        "INSERT INTO suppliers (id, code, name, default_currency, created_at, updated_at) VALUES ('sup-1', 'S-1', 'Lieferant GmbH', 'EUR', 1, 1)"
      )
      await backend.exec(
        "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh-1', 'MAIN', 'Lager', 1)"
      )
      const docs: Array<[string, string]> = [
        [
          "INSERT INTO sales_quotes (id, customer_id, currency_code, status, document_number, created_at, updated_at) VALUES ('q-1', ?, 'EUR', 'draft', 'QUO/001', 1, 1)",
          CUST,
        ],
        [
          "INSERT INTO sales_orders (id, customer_id, currency_code, status, document_number, created_at, updated_at) VALUES ('so-ok', ?, 'EUR', 'confirmed', 'SO/001', 1, 1)",
          CUST,
        ],
        [
          "INSERT INTO sales_orders (id, customer_id, currency_code, status, document_number, created_at, updated_at) VALUES ('so-x', ?, 'EUR', 'cancelled', 'SO/002', 1, 1)",
          CUST,
        ],
        [
          "INSERT INTO delivery_orders (id, document_number, customer_id, warehouse_id, status, issued_at_utc, created_at, updated_at) VALUES ('do-x', 'DO/001', ?, 'wh-1', 'void', 1, 1, 1)",
          CUST,
        ],
        [
          "INSERT INTO purchase_orders (id, supplier_id, currency_code, status, document_number, deleted_at, created_at, updated_at) VALUES ('po-del', ?, 'EUR', 'draft', 'PO/001', 5, 1, 1)",
          'sup-1',
        ],
        [
          "INSERT INTO purchase_orders (id, supplier_id, currency_code, status, document_number, created_at, updated_at) VALUES ('po-ok', ?, 'EUR', 'sent', 'PO/002', 1, 1)",
          'sup-1',
        ],
        [
          "INSERT INTO purchase_debit_notes (id, document_number, supplier_id, currency_code, status, created_at, updated_at) VALUES ('dn-draft', 'DN/001', ?, 'EUR', 'draft', 1, 1)",
          'sup-1',
        ],
        [
          "INSERT INTO delivery_orders (id, document_number, customer_id, warehouse_id, status, issued_at_utc, created_at, updated_at) VALUES ('do-ok', 'DO/002', ?, 'wh-1', 'shipped', 1, 1, 1)",
          CUST,
        ],
        [
          "INSERT INTO purchase_debit_notes (id, document_number, supplier_id, currency_code, status, created_at, updated_at) VALUES ('dn-ok', 'DN/002', ?, 'EUR', 'posted', 1, 1)",
          'sup-1',
        ],
      ]
      for (const [sql, param] of docs) await backend.exec(sql, [param])
    })

    it('sends the PDF and the UBL file, logs it and lists it', async () => {
      const res = await call('mail:send', { ...SEND, attachEinvoice: true })
      const exported = await ok(backend, 'einvoice:export', {
        documentType: 'sales_invoice',
        documentId: INV1,
      })
      const ubl = readFileSync(exported.path as string)
      const attachments = [
        PDF_ATTACHMENT('sales_invoice-INV_2027_001.pdf'),
        {
          filename: 'INV_2027_001.xml',
          contentType: 'application/xml',
          size: ubl.length,
          sha256: sha256(ubl),
        },
      ]
      const log = {
        id: expect.stringMatching(NANOID),
        documentType: 'sales_invoice',
        documentId: INV1,
        to: ['ap@muster.example'],
        cc: ['boss@muster.example'],
        subject: 'Invoice INV/2027/001',
        attachments,
        status: 'sent',
        error: null,
        sentByUserId: rootId,
        sentByUsername: 'root',
        createdAt: T0,
      }
      expect(res).toEqual({ ok: true, log })
      expect(Object.keys(res.log as object)).toEqual(LOG_KEYS)
      expect(await sentMails(backend)).toEqual([
        {
          ...ENVELOPE,
          to: ['ap@muster.example'],
          cc: ['boss@muster.example'],
          subject: 'Invoice INV/2027/001',
          text: 'Dear customer,\nplease find the invoice attached.',
          attachments,
        },
      ])
      expect(
        await call(
          'mail:listLog',
          { documentType: 'sales_invoice', documentId: INV1 },
          STAFF_WINDOW
        )
      ).toEqual({ ok: true, log: [log] })
      expect(await call('mail:listLog', { documentType: 'sales_quote', documentId: INV1 })).toEqual(
        {
          ok: true,
          log: [],
        }
      )
    })

    it('lets a regular user send, lists newest first, and attaches only the PDF by default', async () => {
      const first = await call('mail:send', SEND, STAFF_WINDOW)
      await backend.setNow(T0 + 60)
      const second = await call(
        'mail:send',
        { ...SEND, cc: [], subject: 'Reminder INV/2027/001' },
        STAFF_WINDOW
      )
      expect(first.ok && second.ok).toBe(true)
      const mails = await sentMails(backend)
      expect(mails.map((m) => m.attachments)).toEqual([
        [PDF_ATTACHMENT('sales_invoice-INV_2027_001.pdf')],
        [PDF_ATTACHMENT('sales_invoice-INV_2027_001.pdf')],
      ])
      const listed = await call('mail:listLog', { documentType: 'sales_invoice', documentId: INV1 })
      const rows = listed.log as Array<{
        subject: string
        createdAt: number
        sentByUsername: string
      }>
      expect(rows.map((r) => [r.subject, r.createdAt, r.sentByUsername])).toEqual([
        ['Reminder INV/2027/001', T0 + 60, 'staff'],
        ['Invoice INV/2027/001', T0, 'staff'],
      ])
    })

    it('sends every sendable document type with its PDF name', async () => {
      const cases: Array<[string, string, string]> = [
        ['sales_quote', 'q-1', 'sales_quote-QUO_001.pdf'],
        ['sales_order', 'so-ok', 'sales_order-SO_001.pdf'],
        ['sales_credit_note', CN1, 'sales_credit_note-CN_2027_001.pdf'],
        ['purchase_order', 'po-ok', 'purchase_order-PO_002.pdf'],
        ['customer_statement', CUST, 'customer_statement-C-100.pdf'],
        ['delivery_order', 'do-ok', 'delivery_order-DO_002.pdf'],
        ['purchase_debit_note', 'dn-ok', 'purchase_debit_note-DN_002.pdf'],
      ]
      for (const [documentType, documentId] of cases) {
        const res = await call('mail:send', { ...SEND, documentType, documentId })
        expect(res.ok, documentType).toBe(true)
      }
      const mails = await sentMails(backend)
      expect(mails.map((m) => m.attachments)).toEqual(cases.map(([, , f]) => [PDF_ATTACHMENT(f)]))
      expect(await count(backend, 'mail_log')).toBe(cases.length)
    })

    it('refuses documents that cannot be sent and writes nothing', async () => {
      await insertInvoice(backend, {
        ...INV1_FIXTURE,
        id: 'inv-draft',
        number: null,
        status: 'draft',
      })
      const refusals: Array<[string, string, unknown]> = [
        [
          'sales_invoice',
          'nope',
          { ok: false, code: 'NOT_FOUND', message: 'document_not_found: nope' },
        ],
        [
          'purchase_order',
          'po-del',
          { ok: false, code: 'NOT_FOUND', message: 'document_not_found: po-del' },
        ],
        [
          'customer_statement',
          'nope',
          { ok: false, code: 'NOT_FOUND', message: 'document_not_found: nope' },
        ],
        [
          'sales_invoice',
          'inv-draft',
          {
            ok: false,
            code: 'MAIL_DOCUMENT_NOT_SENDABLE',
            message: 'mail_document_not_sendable: inv-draft',
          },
        ],
        [
          'sales_order',
          'so-x',
          {
            ok: false,
            code: 'MAIL_DOCUMENT_NOT_SENDABLE',
            message: 'mail_document_not_sendable: SO/002',
          },
        ],
        [
          'delivery_order',
          'do-x',
          {
            ok: false,
            code: 'MAIL_DOCUMENT_NOT_SENDABLE',
            message: 'mail_document_not_sendable: DO/001',
          },
        ],
        [
          'purchase_debit_note',
          'dn-draft',
          {
            ok: false,
            code: 'MAIL_DOCUMENT_NOT_SENDABLE',
            message: 'mail_document_not_sendable: DN/001',
          },
        ],
      ]
      for (const [documentType, documentId, expected] of refusals) {
        expect(await call('mail:send', { ...SEND, documentType, documentId }), documentId).toEqual(
          expected
        )
      }
      expect(
        await call('mail:send', {
          ...SEND,
          documentType: 'sales_quote',
          documentId: 'q-1',
          attachEinvoice: true,
        })
      ).toEqual({
        ok: false,
        code: 'EINVOICE_NOT_EXPORTABLE',
        message: 'einvoice_not_exportable: QUO/001',
      })
      expect(await sentMails(backend)).toEqual([])
      expect(await count(backend, 'mail_log')).toBe(0)
    })

    it('refuses an invalid e-invoice attachment before sending anything', async () => {
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: null,
        endpointId: null,
      })
      const res = await call('mail:send', { ...SEND, attachEinvoice: true })
      expect(res).toEqual({
        ok: false,
        code: 'EINVOICE_INVALID',
        message: 'einvoice_invalid: 1',
        issues: [
          {
            rule: 'PEPPOL-EN16931-R020',
            severity: 'error',
            field: 'BT-34',
            message: 'Seller electronic address (endpoint) is required.',
          },
        ],
      })
      expect(await sentMails(backend)).toEqual([])
      expect(await count(backend, 'mail_log')).toBe(0)
    })

    it('needs settings that exist and are switched on', async () => {
      await ok(backend, 'mail:setSettings', { ...SMTP, enabled: false })
      expect(await call('mail:send', SEND)).toEqual({
        ok: false,
        code: 'MAIL_DISABLED',
        message: 'mail_disabled',
      })
      await backend.exec('DELETE FROM mail_settings')
      expect(await call('mail:send', SEND)).toEqual({
        ok: false,
        code: 'MAIL_NOT_CONFIGURED',
        message: 'mail_not_configured',
      })
      expect(await sentMails(backend)).toEqual([])
      expect(await count(backend, 'mail_log')).toBe(0)
    })

    it('logs a failed attempt when the PDF cannot be made, and sends nothing', async () => {
      await installMailFakes(backend, { pdf: false })
      const res = await call('mail:send', SEND)
      expect(res).toEqual({
        ok: false,
        code: 'MAIL_PDF_FAILED',
        message: 'mail_pdf_failed',
        logId: expect.stringMatching(NANOID),
      })
      expect(await sentMails(backend)).toEqual([])
      expect(await logRows()).toEqual([
        { status: 'failed', error: 'mail_pdf_failed', document_id: INV1 },
      ])
      const listed = await call('mail:listLog', { documentType: 'sales_invoice', documentId: INV1 })
      expect((listed.log as Array<{ id: string; attachments: unknown }>)[0]).toMatchObject({
        id: res.logId,
        attachments: [],
        status: 'failed',
        error: 'mail_pdf_failed',
      })
    })

    it('logs a failed send with the error scrubbed and cut to 500 characters', async () => {
      const raw = `boom ${PW}\r\n${'x'.repeat(600)}`
      await installMailFakes(backend, { error: raw })
      const res = await call('mail:send', SEND)
      const clean = `boom ***  ${'x'.repeat(600)}`.slice(0, 500)
      expect(res).toEqual({
        ok: false,
        code: 'MAIL_SEND_FAILED',
        message: `mail_send_failed: ${clean}`,
        logId: expect.stringMatching(NANOID),
      })
      expect((await sentMails(backend)).length).toBe(1)
      const rows = await logRows()
      expect(rows).toEqual([
        { status: 'failed', error: `mail_send_failed: ${clean}`, document_id: INV1 },
      ])
      expect(JSON.stringify(rows)).not.toContain(PW)
    })

    it('reports a password this PC cannot unseal, and sends nothing', async () => {
      await setMailSealing(backend, false)
      expect(await call('mail:send', SEND)).toEqual({
        ok: false,
        code: 'MAIL_PASSWORD_UNREADABLE',
        message: 'mail_password_unreadable',
      })
      expect(await sentMails(backend)).toEqual([])
      expect(await count(backend, 'mail_log')).toBe(0)
    })

    it('validates the payloads and writes nothing', async () => {
      await expectInvalid(backend, 'mail:send', [
        {},
        { ...SEND, documentType: 'vendor_bill' },
        { ...SEND, documentType: 'payslip' },
        { ...SEND, documentId: '' },
        { ...SEND, to: [] },
        { ...SEND, to: ['not-an-address'] },
        { ...SEND, to: ['a@b.example\r\nBcc: x@y.example'] },
        { ...SEND, to: Array.from({ length: 11 }, (_, i) => `u${i}@b.example`) },
        {
          ...SEND,
          to: Array.from({ length: 6 }, (_, i) => `u${i}@b.example`),
          cc: Array.from({ length: 5 }, (_, i) => `c${i}@b.example`),
        },
        { ...SEND, cc: ['x'] },
        { ...SEND, subject: '' },
        { ...SEND, subject: 'x'.repeat(201) },
        { ...SEND, subject: 'Hi\r\nBcc: x@y.example' },
        { ...SEND, body: 'x'.repeat(10_001) },
        { ...SEND, body: 'bell\u0007' },
        { ...SEND, html: '' },
        { ...SEND, html: 'x'.repeat(2_000_001) },
        { ...SEND, attachEinvoice: 'yes' },
        { ...SEND, format: 'ubl' },
        { ...SEND, buyerReference: 'x'.repeat(201) },
      ])
      await expectInvalid(backend, 'mail:listLog', [
        {},
        { documentType: 'x', documentId: INV1 },
        { documentType: 'sales_invoice', documentId: '' },
      ])
      expect(await sentMails(backend)).toEqual([])
      expect(await count(backend, 'mail_log')).toBe(0)
    })
  })

  // ── access ─────────────────────────────────────────────────────────────

  describe('access', () => {
    it('answers UNAUTHENTICATED on every mail channel when signed out', async () => {
      for (const channel of MAIL_CHANNELS) {
        expect(guard(await call(channel, {}, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
    })
  })
})
