/**
 * TDD tests for the masters service (plan todo 21).
 *
 * Customers + Suppliers master-data CRUD, decoupled from Sales (todo 19)
 * and Purchasing (todo 20) — those modules reference `customers` /
 * `suppliers` by FK but own their own per-module state.
 *
 * Plan-mandated cases (Wave 3, todo 21 acceptance):
 *   (a) createCustomer persists + returns mapped camelCase
 *   (b) duplicate code → throws
 *   (c) duplicate non-null tax_id → throws
 *   (d) softDeleteCustomer sets deleted_at; listCustomers default
 *       excludes it; includeDeleted: true shows it
 *   (e) updateCustomer changes name + updated_at
 *   (f) createSupplier + list + soft-delete round-trip
 *   (g) audit rows written for customer create + soft-delete
 *
 * Bonus cases:
 *   - snake_case → camelCase projection (matches `inventoryItemSchema`
 *     pattern: id/code/name/email/phone/defaultCurrency/taxId).
 *   - `listCustomers({})` excludes soft-deleted by default.
 *   - include-deleted: false and true round-trip.
 *   - getCustomer returns null for soft-deleted (no resurrection).
 *   - duplicate code/taxId on update doesn't trip (different row).
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createCustomer,
  createSupplier,
  getCustomer,
  listCustomers,
  listSuppliers,
  softDeleteCustomer,
  softDeleteSupplier,
  updateCustomer,
} from '../src/main/masters/service'

describe('masters service (todo 21 — customers + suppliers master-data CRUD)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
    seedCurrencies(getDb())
  })

  afterEach(() => {
    flushSync()
    resetAuditWriterForTests()
    closeDb()
  })

  describe('customers', () => {
    it('(a) createCustomer persists + returns mapped camelCase shape', () => {
      const c = createCustomer({
        code: 'CUST-001',
        name: 'Acme Corp',
        email: 'billing@acme.com',
        phone: '+1-555-1212',
        address: '1 Main St',
        defaultCurrency: 'USD',
        taxId: 'TAX-001',
        createdByUserId: null,
      })

      expect(c.id).toBeTruthy()
      expect(c.code).toBe('CUST-001')
      expect(c.name).toBe('Acme Corp')
      expect(c.email).toBe('billing@acme.com')
      expect(c.phone).toBe('+1-555-1212')
      expect(c.address).toBe('1 Main St')
      expect(c.defaultCurrency).toBe('USD')
      expect(c.taxId).toBe('TAX-001')

      // DB row exists with the snake_case columns
      const row = getDb()
        .prepare('SELECT code, default_currency, tax_id FROM customers WHERE id = ?')
        .get(c.id) as { code: string; default_currency: string; tax_id: string }
      expect(row.code).toBe('CUST-001')
      expect(row.default_currency).toBe('USD')
      expect(row.tax_id).toBe('TAX-001')
    })

    it('createCustomer maps DB snake_case → camelCase (taxId / defaultCurrency)', () => {
      const c = createCustomer({
        code: 'CUST-SHAPE',
        name: 'Shape',
        defaultCurrency: 'IDR',
        createdByUserId: null,
      })

      expect(Object.keys(c).sort()).toEqual(
        [
          'address',
          'code',
          'createdAt',
          'defaultCurrency',
          'email',
          'id',
          'name',
          'nitku',
          'paymentTermsDays',
          'phone',
          'ppnCollector',
          'taxCountry',
          'taxId',
          'taxIdType',
          'updatedAt',
        ].sort()
      )
      expect(c.defaultCurrency).toBe('IDR')
      expect(c.taxId).toBeNull()
    })

    it('createCustomer defaults missing optional fields to null', () => {
      const c = createCustomer({
        code: 'CUST-MIN',
        name: 'Minimal',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })

      expect(c.email).toBeNull()
      expect(c.phone).toBeNull()
      expect(c.address).toBeNull()
      expect(c.taxId).toBeNull()
    })

    it('(b) duplicate customer code → throws', () => {
      createCustomer({
        code: 'CUST-DUP',
        name: 'First',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      expect(() =>
        createCustomer({
          code: 'CUST-DUP',
          name: 'Second',
          defaultCurrency: 'USD',
          createdByUserId: null,
        })
      ).toThrow(/customer_code_exists/i)
    })

    it('(c) duplicate non-null tax_id → throws', () => {
      createCustomer({
        code: 'CUST-A',
        name: 'Alpha',
        defaultCurrency: 'USD',
        taxId: 'SHARED-TAX',
        createdByUserId: null,
      })
      expect(() =>
        createCustomer({
          code: 'CUST-B',
          name: 'Beta',
          defaultCurrency: 'USD',
          taxId: 'SHARED-TAX',
          createdByUserId: null,
        })
      ).toThrow(/duplicate_tax_id/i)
    })

    it('createCustomer allows duplicate NULL tax_id (SQLite unique semantics)', () => {
      // Two customers without a tax_id is OK — SQLite UNIQUE allows
      // multiple NULLs by default. The DB-level index is what enforces
      // non-null uniqueness; the service layer throws duplicate_tax_id
      // on a non-NULL collision.
      const a = createCustomer({
        code: 'CUST-NULL-A',
        name: 'NoTaxA',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      const b = createCustomer({
        code: 'CUST-NULL-B',
        name: 'NoTaxB',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      expect(a.taxId).toBeNull()
      expect(b.taxId).toBeNull()
      expect(listCustomers({})).toHaveLength(2)
    })

    it('(d) softDeleteCustomer sets deleted_at; listCustomers default excludes it', () => {
      const c = createCustomer({
        code: 'CUST-DEL',
        name: 'Doomed',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      expect(listCustomers({})).toHaveLength(1)

      softDeleteCustomer(c.id)

      // Default excludes soft-deleted
      expect(listCustomers({})).toHaveLength(0)

      // includeDeleted: true returns it
      const withDeleted = listCustomers({ includeDeleted: true })
      expect(withDeleted).toHaveLength(1)
      expect(withDeleted[0]?.id).toBe(c.id)
    })

    it('getCustomer returns null for soft-deleted rows (no resurrection)', () => {
      const c = createCustomer({
        code: 'CUST-RES',
        name: 'Resurrect?',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      softDeleteCustomer(c.id)
      expect(getCustomer(c.id)).toBeNull()
    })

    it('(e) updateCustomer changes name + updated_at; updated_at ≥ created_at', () => {
      const c = createCustomer({
        code: 'CUST-UP',
        name: 'Before',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      const beforeDb = getDb()
        .prepare('SELECT created_at, updated_at FROM customers WHERE id = ?')
        .get(c.id) as { created_at: number; updated_at: number }

      const updated = updateCustomer(c.id, { name: 'After' })
      expect(updated.name).toBe('After')

      const afterDb = getDb()
        .prepare('SELECT created_at, updated_at FROM customers WHERE id = ?')
        .get(c.id) as { created_at: number; updated_at: number }
      expect(afterDb.created_at).toBe(beforeDb.created_at)
      expect(afterDb.updated_at).toBeGreaterThanOrEqual(beforeDb.updated_at)
    })

    it('updateCustomer throws on duplicate code (different row already owns it)', () => {
      createCustomer({
        code: 'CUST-TAKEN',
        name: 'Taken',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      const target = createCustomer({
        code: 'CUST-FREE',
        name: 'Free',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      expect(() => updateCustomer(target.id, { code: 'CUST-TAKEN' })).toThrow(
        /customer_code_exists/i
      )
    })

    it('listCustomers supports pagination via limit + offset', () => {
      for (let i = 0; i < 5; i++) {
        createCustomer({
          code: `CUST-P-${i}`,
          name: `Customer ${i}`,
          defaultCurrency: 'USD',
          createdByUserId: null,
        })
      }
      const page1 = listCustomers({ limit: 2, offset: 0 })
      const page2 = listCustomers({ limit: 2, offset: 2 })
      expect(page1).toHaveLength(2)
      expect(page2).toHaveLength(2)
      expect(page1[0]?.id).not.toBe(page2[0]?.id)
    })
  })

  describe('suppliers', () => {
    it('(f) createSupplier + list + soft-delete round-trip', () => {
      const s = createSupplier({
        code: 'SUP-001',
        name: 'Widget Inc',
        email: 'ap@widget.com',
        defaultCurrency: 'USD',
        taxId: 'SUPTAX-001',
        createdByUserId: null,
      })

      expect(s.code).toBe('SUP-001')
      expect(s.name).toBe('Widget Inc')
      expect(s.defaultCurrency).toBe('USD')
      expect(s.taxId).toBe('SUPTAX-001')

      const list = listSuppliers({})
      expect(list).toHaveLength(1)
      expect(list[0]?.id).toBe(s.id)

      softDeleteSupplier(s.id)
      expect(listSuppliers({})).toHaveLength(0)
      expect(listSuppliers({ includeDeleted: true })).toHaveLength(1)
    })

    it('createSupplier rejects duplicate code', () => {
      createSupplier({
        code: 'SUP-DUP',
        name: 'First',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      expect(() =>
        createSupplier({
          code: 'SUP-DUP',
          name: 'Second',
          defaultCurrency: 'USD',
          createdByUserId: null,
        })
      ).toThrow(/supplier_code_exists/i)
    })

    it('createSupplier rejects duplicate non-null tax_id', () => {
      createSupplier({
        code: 'SUP-A',
        name: 'Alpha',
        defaultCurrency: 'USD',
        taxId: 'SUPTAX-DUP',
        createdByUserId: null,
      })
      expect(() =>
        createSupplier({
          code: 'SUP-B',
          name: 'Beta',
          defaultCurrency: 'USD',
          taxId: 'SUPTAX-DUP',
          createdByUserId: null,
        })
      ).toThrow(/duplicate_tax_id/i)
    })

    it('customer and supplier tax_ids are independent (no cross-table uniqueness)', () => {
      // The unique tax_id index is per-table; a customer and a supplier
      // may share the same tax_id without conflict (they are different
      // business entities). Plan: "DO NOT allow multiple
      // customers/suppliers with the same tax_id" — read as per-table.
      createCustomer({
        code: 'CUST-X',
        name: 'X',
        defaultCurrency: 'USD',
        taxId: 'SAME-TAX',
        createdByUserId: null,
      })
      expect(() =>
        createSupplier({
          code: 'SUP-X',
          name: 'X',
          defaultCurrency: 'USD',
          taxId: 'SAME-TAX',
          createdByUserId: null,
        })
      ).not.toThrow()
    })
  })

  describe('audit log wiring', () => {
    it('(g) audit rows written for customer create + soft-delete', () => {
      const c = createCustomer({
        code: 'CUST-AUD',
        name: 'Audited',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      softDeleteCustomer(c.id)

      // audit() is setImmediate-batched; drain then inspect.
      flushSync()
      resetAuditWriterForTests()

      const rows = getDb()
        .prepare(
          'SELECT entity, entity_id, action FROM audit_log WHERE entity = ? AND entity_id = ? ORDER BY ts_utc ASC'
        )
        .all('customer', c.id) as { entity: string; entity_id: string; action: string }[]

      expect(rows).toHaveLength(2)
      expect(rows[0]?.action).toBe('create')
      expect(rows[1]?.action).toBe('delete')
    })

    it('createSupplier writes an audit_log row (entity=supplier, action=create)', () => {
      const s = createSupplier({
        code: 'SUP-AUD',
        name: 'Audited',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })

      flushSync()
      resetAuditWriterForTests()

      const rows = getDb()
        .prepare(
          'SELECT entity, entity_id, action FROM audit_log WHERE entity = ? AND entity_id = ?'
        )
        .all('supplier', s.id) as { entity: string; entity_id: string; action: string }[]

      expect(rows).toHaveLength(1)
      expect(rows[0]?.action).toBe('create')
    })
  })
})
