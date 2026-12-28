/**
 * Parity — customers and suppliers (masters:*), including the two balance
 * summaries.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - list: order by code, live rows only unless includeDeleted, limit and
 *     offset, no cap;
 *   - save (create): automatic code from the sequence (skipping taken
 *     codes, and moving the stored counter), trimmed code, untrimmed name,
 *     default currency IDR, Coretax buyer identity normalisation, unique
 *     code / tax id, unknown currency fails;
 *   - save (update): merge rules, blank code keeps the old one, null clears
 *     terms and tax fields, deleted rows cannot be edited;
 *   - soft delete: hides the row, frees the code, keeps the tax id taken;
 *   - every change audited with the session actor; refused changes write
 *     nothing;
 *   - summaries: outstanding (with payments, credit/debit notes, voids,
 *     foreign currency), overdue, open document count, last activity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DAY,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertDebitNote,
  insertInvoice,
  insertItem,
  insertPaymentMade,
  insertPaymentReceived,
  insertPurchaseOrder,
  insertSalesOrder,
  insertStockMovementIn,
  insertSupplier,
  insertWarehouse,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const CUSTOMER_KEYS = [
  'id',
  'code',
  'name',
  'email',
  'phone',
  'address',
  'defaultCurrency',
  'taxId',
  'paymentTermsDays',
  'taxIdType',
  'taxCountry',
  'nitku',
  'ppnCollector',
  'createdAt',
  'updatedAt',
]
const SUPPLIER_KEYS = [
  'id',
  'code',
  'name',
  'email',
  'phone',
  'address',
  'defaultCurrency',
  'taxId',
  'paymentTermsDays',
  'createdAt',
  'updatedAt',
]

describe.each(BACKENDS)('masters ($name backend)', (backend) => {
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  async function saveCustomer(payload: Record<string, unknown>) {
    return backend.invoke('masters:saveCustomer', payload, STAFF_WINDOW)
  }

  describe('customers', () => {
    it('creates a customer with an automatic code and the full shape', async () => {
      const res = await saveCustomer({ name: '  PT Satu  ', email: 'a@b.co', phone: '0812' })
      expect(res.ok).toBe(true)
      const c = res.customer as Record<string, unknown>
      expect(Object.keys(c)).toEqual(CUSTOMER_KEYS)
      expect(c).toEqual({
        id: expect.stringMatching(/^[A-Za-z0-9_-]{21}$/),
        code: 'CUST-001',
        name: '  PT Satu  ',
        email: 'a@b.co',
        phone: '0812',
        address: null,
        defaultCurrency: 'IDR',
        taxId: null,
        paymentTermsDays: null,
        taxIdType: null,
        taxCountry: null,
        nitku: null,
        ppnCollector: null,
        createdAt: T0,
        updatedAt: T0,
      })
      const stored = await backend.sql<{ value: string; updated_by_user_id: string }>(
        "SELECT value, updated_by_user_id FROM settings WHERE key = 'sequence.config.customer'"
      )
      expect(stored).toEqual([
        {
          value: '{"pattern":"CUST-[0-999]","nextNumber":2,"resetPolicy":"never"}',
          updated_by_user_id: staffId,
        },
      ])
      const audit = await backend.sql(
        "SELECT actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = 'customer'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: staffId,
          entity: 'customer',
          entity_id: c.id,
          action: 'create',
          before_json: null,
          after_json: JSON.stringify(c),
          ts_utc: T0,
        },
      ])
      const row = await backend.sql('SELECT created_by_user_id, deleted_at FROM customers')
      expect(row).toEqual([{ created_by_user_id: null, deleted_at: null }])
    })

    it('skips codes already used, trims a given code, and keeps blank-string fields as given', async () => {
      await saveCustomer({ code: '  CUST-001 ', name: 'Manual', email: '', taxId: 'T-1' })
      const auto = await saveCustomer({ code: '   ', name: 'Auto' })
      expect((auto.customer as { code: string }).code).toBe('CUST-002')
      const manual = await backend.sql('SELECT code, email, tax_id FROM customers ORDER BY code')
      expect(manual).toEqual([
        { code: 'CUST-001', email: '', tax_id: 'T-1' },
        { code: 'CUST-002', email: null, tax_id: null },
      ])
    })

    it('normalises the Coretax buyer identity and rejects invalid values', async () => {
      const ok = await saveCustomer({
        name: 'Buyer',
        taxIdType: 'nik',
        taxCountry: 'mmr',
        nitku: '0021.1122.2344.4000.000.001',
        ppnCollector: 'government',
        paymentTermsDays: 30,
      })
      expect(ok.customer).toMatchObject({
        taxIdType: 'nik',
        taxCountry: 'MM',
        nitku: '0021112223444000000001',
        ppnCollector: 'government',
        paymentTermsDays: 30,
      })
      const bad: Array<[Record<string, unknown>, string, string]> = [
        [{ taxCountry: '1A' }, 'MASTERS_INVALID_INPUT', 'invalid_tax_country: 1A'],
        [{ taxCountry: 'a' }, 'MASTERS_INVALID_INPUT', 'invalid_tax_country: A'],
        [{ nitku: ' 123 ' }, 'MASTERS_INVALID_INPUT', 'invalid_nitku: 123'],
      ]
      for (const [patch, code, message] of bad) {
        const res = await saveCustomer({ name: 'X', ...patch })
        expect(res, JSON.stringify(patch)).toEqual({ ok: false, code, message })
      }
      for (const patch of [
        { taxIdType: 'ktp' },
        { ppnCollector: 'private' },
        { taxCountry: 'INDO' },
        { nitku: 'x'.repeat(31) },
        { paymentTermsDays: 3651 },
        { paymentTermsDays: -1 },
        { paymentTermsDays: 1.5 },
        { name: '' },
        { email: null },
      ]) {
        const res = await saveCustomer({ name: 'X', ...patch })
        expect(res, JSON.stringify(patch)).toMatchObject({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      const n = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM customers')
      expect(n[0]?.n).toBe(1)
    })

    it('does not move the customer counter when an automatic-code save is refused', async () => {
      const fk = await invokeOutcome(
        backend,
        'masters:saveCustomer',
        { name: 'No currency', defaultCurrency: 'EUR' },
        STAFF_WINDOW
      )
      expect(fk).toEqual({ kind: 'failure', message: 'FOREIGN KEY constraint failed' })
      expect(await saveCustomer({ name: 'Bad country', taxCountry: '1A' })).toMatchObject({
        code: 'MASTERS_INVALID_INPUT',
      })
      expect(
        await backend.sql("SELECT * FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([])
      expect(await backend.sql('SELECT * FROM customers')).toEqual([])
      const ok = await saveCustomer({ name: 'First real' })
      expect((ok.customer as { code: string }).code).toBe('CUST-001')
    })

    it('refuses a duplicate code or tax id, and an unknown currency fails', async () => {
      await saveCustomer({ code: 'C-1', name: 'One', taxId: 'NPWP-1' })
      expect(await saveCustomer({ code: 'C-1', name: 'Two' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_CODE_EXISTS',
        message: 'customer_code_exists: C-1',
      })
      expect(await saveCustomer({ code: 'C-2', name: 'Two', taxId: 'NPWP-1' })).toEqual({
        ok: false,
        code: 'MASTERS_DUPLICATE_TAX_ID',
        message: 'duplicate_tax_id: NPWP-1',
      })
      const outcome = await invokeOutcome(
        backend,
        'masters:saveCustomer',
        { code: 'C-3', name: 'Three', defaultCurrency: 'EUR' },
        STAFF_WINDOW
      )
      expect(outcome).toEqual({ kind: 'failure', message: 'FOREIGN KEY constraint failed' })
      const n = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM customers')
      expect(n[0]?.n).toBe(1)
      const audits = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'customer'"
      )
      expect(audits[0]?.n).toBe(1)
    })

    it('updates with merge rules and audits before and after', async () => {
      const created = await saveCustomer({
        code: 'C-1',
        name: 'One',
        email: 'one@x.co',
        paymentTermsDays: 14,
        taxIdType: 'tin',
        nitku: '1234567890123456789012',
      })
      const id = (created.customer as { id: string }).id
      await backend.setNow(T0 + 60)
      const res = await saveCustomer({
        id,
        code: '  ',
        name: 'One Renamed',
        phone: '021',
        paymentTermsDays: null,
        taxIdType: null,
      })
      expect(res.customer).toMatchObject({
        id,
        code: 'C-1',
        name: 'One Renamed',
        email: 'one@x.co',
        phone: '021',
        paymentTermsDays: null,
        taxIdType: null,
        nitku: '1234567890123456789012',
        createdAt: T0,
        updatedAt: T0 + 60,
      })
      const audit = await backend.sql<{ action: string; before_json: string; after_json: string }>(
        "SELECT action, before_json, after_json FROM audit_log WHERE entity = 'customer' ORDER BY rowid"
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'update'])
      expect(audit[1]?.before_json).toBe(JSON.stringify(created.customer))
      expect(audit[1]?.after_json).toBe(JSON.stringify(res.customer))
    })

    it('cannot update a deleted or unknown customer; an empty id creates', async () => {
      expect(await saveCustomer({ id: 'nope', name: 'X' })).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: 'customer_not_found: nope',
      })
      const created = await saveCustomer({ id: '', name: 'Created by empty id' })
      expect(created.ok).toBe(true)
      const id = (created.customer as { id: string }).id
      await backend.invoke('masters:softDeleteCustomer', { id }, STAFF_WINDOW)
      expect(await saveCustomer({ id, name: 'X' })).toMatchObject({
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
      })
    })

    it('soft-deletes: hides the row, frees the code, still blocks the tax id', async () => {
      const a = await saveCustomer({ code: 'C-1', name: 'A', taxId: 'T-9' })
      const id = (a.customer as { id: string }).id
      await backend.setNow(T0 + 5)
      expect(await backend.invoke('masters:softDeleteCustomer', { id }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await backend.invoke('masters:softDeleteCustomer', { id }, STAFF_WINDOW)).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: `customer_not_found: ${id}`,
      })
      expect(await backend.sql('SELECT deleted_at, updated_at FROM customers')).toEqual([
        { deleted_at: T0 + 5, updated_at: T0 + 5 },
      ])
      expect((await saveCustomer({ code: 'C-1', name: 'Reuse' })).ok).toBe(true)
      expect(await saveCustomer({ code: 'C-2', name: 'Tax', taxId: 'T-9' })).toMatchObject({
        code: 'MASTERS_DUPLICATE_TAX_ID',
      })
      const del = await backend.sql<{
        action: string
        before_json: string
        after_json: string | null
      }>(
        "SELECT action, before_json, after_json FROM audit_log WHERE entity = 'customer' AND action = 'delete'"
      )
      expect(del).toEqual([
        { action: 'delete', before_json: JSON.stringify(a.customer), after_json: null },
      ])
    })

    it('lists by code, live only by default, with limit and offset', async () => {
      for (const [code, name] of [
        ['B', 'Bee'],
        ['a', 'lower'],
        ['A', 'Ay'],
        ['C', 'See'],
      ]) {
        await saveCustomer({ code, name })
      }
      const all = await backend.invoke('masters:listCustomers', {}, STAFF_WINDOW)
      expect((all.customers as Array<{ code: string }>).map((c) => c.code)).toEqual([
        'A',
        'B',
        'C',
        'a',
      ])
      const del = (all.customers as Array<{ id: string; code: string }>).find((c) => c.code === 'B')
      await backend.invoke('masters:softDeleteCustomer', { id: del?.id }, STAFF_WINDOW)
      const live = await backend.invoke('masters:listCustomers', {}, STAFF_WINDOW)
      expect((live.customers as Array<{ code: string }>).map((c) => c.code)).toEqual([
        'A',
        'C',
        'a',
      ])
      const withDeleted = await backend.invoke(
        'masters:listCustomers',
        { includeDeleted: true },
        STAFF_WINDOW
      )
      expect((withDeleted.customers as Array<{ code: string }>).map((c) => c.code)).toEqual([
        'A',
        'B',
        'C',
        'a',
      ])
      expect(Object.keys((withDeleted.customers as object[])[1] as object)).toEqual(CUSTOMER_KEYS)
      const page = await backend.invoke(
        'masters:listCustomers',
        { limit: 2, offset: 1 },
        STAFF_WINDOW
      )
      expect((page.customers as Array<{ code: string }>).map((c) => c.code)).toEqual(['C', 'a'])
      expect(await backend.invoke('masters:listCustomers', { limit: 0 }, STAFF_WINDOW)).toEqual({
        ok: true,
        customers: [],
      })
      expect(
        await backend.invoke('masters:listCustomers', { offset: -1 }, STAFF_WINDOW)
      ).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })
  })

  describe('suppliers', () => {
    it('creates, updates, lists and soft-deletes a supplier', async () => {
      const res = await backend.invoke(
        'masters:saveSupplier',
        { name: 'CV Dua', taxId: 'S-1', paymentTermsDays: 7 },
        STAFF_WINDOW
      )
      const s = res.supplier as Record<string, unknown>
      expect(Object.keys(s)).toEqual(SUPPLIER_KEYS)
      expect(s).toMatchObject({
        code: 'SUP-001',
        name: 'CV Dua',
        defaultCurrency: 'IDR',
        taxId: 'S-1',
        paymentTermsDays: 7,
        createdAt: T0,
      })
      expect(
        await backend.invoke('masters:saveSupplier', { name: 'Dup', code: 'SUP-001' }, STAFF_WINDOW)
      ).toEqual({
        ok: false,
        code: 'MASTERS_SUPPLIER_CODE_EXISTS',
        message: 'supplier_code_exists: SUP-001',
      })
      expect(
        await backend.invoke('masters:saveSupplier', { name: 'Dup', taxId: 'S-1' }, STAFF_WINDOW)
      ).toEqual({ ok: false, code: 'MASTERS_DUPLICATE_TAX_ID', message: 'duplicate_tax_id: S-1' })
      const upd = await backend.invoke(
        'masters:saveSupplier',
        { id: s.id, name: 'CV Dua Baru', paymentTermsDays: null },
        STAFF_WINDOW
      )
      expect(upd.supplier).toMatchObject({
        name: 'CV Dua Baru',
        paymentTermsDays: null,
        taxId: 'S-1',
      })
      expect(
        await backend.invoke('masters:saveSupplier', { id: 'missing', name: 'X' }, STAFF_WINDOW)
      ).toEqual({
        ok: false,
        code: 'MASTERS_SUPPLIER_NOT_FOUND',
        message: 'supplier_not_found: missing',
      })
      expect(
        await backend.invoke('masters:softDeleteSupplier', { id: s.id }, STAFF_WINDOW)
      ).toEqual({ ok: true })
      expect(await backend.invoke('masters:listSuppliers', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        suppliers: [],
      })
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'supplier' ORDER BY rowid"
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'update', 'delete'])
    })
  })

  describe('summaries', () => {
    it('summarises a customer: outstanding, overdue, open documents, last activity', async () => {
      await insertCustomer(backend, { id: 'cu', code: 'CU', name: 'Cust', at: T0 - 90 * DAY })
      // Posted, overdue, half paid, plus a voided payment that does not count.
      await insertInvoice(backend, {
        id: 'inv1',
        customerId: 'cu',
        number: 'INV-1',
        total: '1000.00',
        status: 'posted',
        postedAt: T0 - 30 * DAY,
        dueAt: T0 - 10 * DAY,
        createdAt: T0 - 30 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'p1',
        customerId: 'cu',
        invoiceId: 'inv1',
        amount: '400',
        amountBase: '400',
        paidAt: T0 - 20 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'p2',
        customerId: 'cu',
        invoiceId: 'inv1',
        amount: '50',
        paidAt: T0 - 19 * DAY,
        voidedAt: T0 - 18 * DAY,
      })
      // Posted in USD, not yet due, with a posted credit note.
      await insertInvoice(backend, {
        id: 'inv2',
        customerId: 'cu',
        number: 'INV-2',
        total: '10.5',
        currency: 'USD',
        rate: '16000.333',
        status: 'posted',
        postedAt: T0 - 5 * DAY,
        dueAt: T0 + 25 * DAY,
        createdAt: T0 - 5 * DAY,
      })
      await insertCreditNote(backend, {
        id: 'cn1',
        customerId: 'cu',
        invoiceId: 'inv2',
        number: 'CN-1',
        total: '2.5',
        totalBase: '40000.8325',
        status: 'posted',
        postedAt: T0 - 4 * DAY,
        createdAt: T0 - 4 * DAY,
      })
      // Voided invoice: counted then reversed. Draft: ignored except for activity.
      await insertInvoice(backend, {
        id: 'inv3',
        customerId: 'cu',
        number: 'INV-3',
        total: '777',
        status: 'void',
        postedAt: T0 - 60 * DAY,
        voidedAt: T0 - 59 * DAY,
        createdAt: T0 - 60 * DAY,
      })
      await insertInvoice(backend, {
        id: 'inv4',
        customerId: 'cu',
        number: null,
        total: '5',
        status: 'draft',
        createdAt: T0 - 2 * DAY,
        updatedAt: T0 - 1 * DAY,
      })
      await insertSalesOrder(backend, {
        id: 'so1',
        customerId: 'cu',
        number: 'SO-1',
        status: 'draft',
        createdAt: T0 - 3 * DAY,
      })

      const res = await backend.invoke(
        'masters:getCustomerSummary',
        { customerId: 'cu' },
        STAFF_WINDOW
      )
      // 1000 - 400 + 168003.4965 (10.5 x 16000.333) - 40000.8325 = 128602.6640
      expect(res).toEqual({
        ok: true,
        summary: {
          partyId: 'cu',
          baseCurrency: 'IDR',
          outstandingBase: '128602.6640',
          overdueBase: '600.0000',
          openDocumentCount: 2,
          lastActivityAt: T0 - 1 * DAY,
        },
      })
      expect(
        await backend.invoke('masters:getCustomerSummary', { customerId: 'nobody' }, STAFF_WINDOW)
      ).toEqual({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: 'customer_not_found: nobody',
      })
    })

    it('summarises an empty and a soft-deleted customer', async () => {
      await insertCustomer(backend, { id: 'e', code: 'E', name: 'Empty', at: T0 })
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, 'e'])
      expect(
        await backend.invoke('masters:getCustomerSummary', { customerId: 'e' }, STAFF_WINDOW)
      ).toEqual({
        ok: true,
        summary: {
          partyId: 'e',
          baseCurrency: 'IDR',
          outstandingBase: '0.0000',
          overdueBase: '0.0000',
          openDocumentCount: 0,
          lastActivityAt: null,
        },
      })
    })

    it('summarises a supplier, valuing a stocked bill at received cost', async () => {
      await insertSupplier(backend, { id: 'su', code: 'SU', name: 'Supp', at: T0 - 90 * DAY })
      await insertWarehouse(backend, 'w1')
      await insertItem(backend, { id: 'it1', sku: 'SKU-1', name: 'Widget', at: T0 - 90 * DAY })
      // Bill total 1110 incl. 110 tax, but received at 3 x 333.3333 = 999.9999 -> 1000.0000 + 110 tax.
      await insertBill(backend, {
        id: 'b1',
        supplierId: 'su',
        number: 'BILL-1',
        total: '1110',
        taxAmount: '110',
        status: 'posted',
        postedAt: T0 - 40 * DAY,
        dueAt: T0 - 10 * DAY,
        createdAt: T0 - 40 * DAY,
      })
      await insertStockMovementIn(backend, {
        id: 'm1',
        itemId: 'it1',
        warehouseId: 'w1',
        qtyIn: '3',
        unitCost: '333.33333',
        refType: 'vendor_bill',
        refId: 'b1',
        at: T0 - 40 * DAY,
      })
      await insertPaymentMade(backend, {
        id: 'pm1',
        supplierId: 'su',
        billId: 'b1',
        amount: '100',
        paidAt: T0 - 30 * DAY,
      })
      await insertDebitNote(backend, {
        id: 'dn1',
        supplierId: 'su',
        billId: 'b1',
        number: 'DN-1',
        total: '10',
        status: 'posted',
        postedAt: T0 - 29 * DAY,
        createdAt: T0 - 29 * DAY,
      })
      // A service bill with no stock movements counts at its total.
      await insertBill(backend, {
        id: 'b2',
        supplierId: 'su',
        number: 'BILL-2',
        total: '250',
        status: 'posted',
        postedAt: T0 - 3 * DAY,
        dueAt: T0 + 30 * DAY,
        createdAt: T0 - 3 * DAY,
        updatedAt: T0 - 2 * DAY,
      })
      await insertPurchaseOrder(backend, {
        id: 'po1',
        supplierId: 'su',
        number: 'PO-1',
        status: 'draft',
        createdAt: T0 - 6 * DAY,
      })

      const res = await backend.invoke(
        'masters:getSupplierSummary',
        { supplierId: 'su' },
        STAFF_WINDOW
      )
      // b1: 1000.0000 + 110 - 100 - 10 = 1000; b2: 250 -> 1250
      expect(res).toEqual({
        ok: true,
        summary: {
          partyId: 'su',
          baseCurrency: 'IDR',
          outstandingBase: '1250.0000',
          overdueBase: '1000.0000',
          openDocumentCount: 2,
          lastActivityAt: T0 - 2 * DAY,
        },
      })
      expect(
        await backend.invoke('masters:getSupplierSummary', { supplierId: 'x' }, STAFF_WINDOW)
      ).toEqual({ ok: false, code: 'MASTERS_SUPPLIER_NOT_FOUND', message: 'supplier_not_found: x' })
    })
  })
})
