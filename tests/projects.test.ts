/**
 * Projects (add-on): progress billing with retention, linked documents,
 * profit from the ledger.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { requireSystemAccount, seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { policyFor } from '../src/main/auth/ipc-policy'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse } from '../src/main/inventory/service'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import {
  billProgress,
  createProject,
  getProject,
  linkDocument,
  releaseRetention,
  unlinkDocument,
} from '../src/main/projects/service'
import { createVendorBill, postVendorBill, voidVendorBill } from '../src/main/purchasing/service'
import { createInvoice, getInvoice, postInvoice } from '../src/main/sales/service'

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  ensureDefaultWarehouse()
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function setup() {
  const c = createCustomer({ code: 'C1', name: 'PT Pemilik Gedung', createdByUserId: null })
  const project = createProject({
    name: 'Renovasi Kantor',
    customerId: c.id,
    contractValue: '100000000',
    retentionPct: '5',
    taxRate: '11',
  })
  return { c, project }
}

describe('projects', () => {
  it('bills progress less retention, never past the contract, then releases retention', () => {
    const { project } = setup()
    expect(project.code).toBe('PRJ-0001')
    const t1 = billProgress({ projectId: project.id, description: 'Termin 1', percent: '30' })
    // Gross 30,000,000; 5% retention held → invoice for 28,500,000 + PPN.
    expect(t1).toMatchObject({
      kind: 'progress',
      gross: '30000000.0000',
      retention: '1500000.0000',
    })
    const inv = getInvoice(t1.invoiceId)
    expect(inv).toMatchObject({
      status: 'draft',
      subtotal: '28500000.0000',
      taxAmount: '3135000.0000',
    })

    expect(() => billProgress({ projectId: project.id, description: 'x', percent: '71' })).toThrow(
      /billing_exceeds_contract/
    )
    billProgress({ projectId: project.id, description: 'Termin 2', percent: '70' })
    const p = getProject(project.id)
    expect(p).toMatchObject({
      billedGross: '100000000.0000',
      billedPct: '100.00',
      retentionHeld: '5000000.0000',
    })
    const rel = releaseRetention({ projectId: project.id })
    expect(rel).toMatchObject({ kind: 'retention', gross: '5000000.0000' })
    expect(getProject(project.id).retentionHeld).toBe('0.0000')
    expect(() => releaseRetention({ projectId: project.id })).toThrow(/no_retention_held/)
    expect(() =>
      unlinkDocument({ projectId: project.id, docType: 'sales_invoice', docId: t1.invoiceId })
    ).toThrow(/billing_invoice_stays_linked/)
  })

  it('profit = revenue of linked invoices − costs of linked bills; voids drop out', () => {
    const { c, project } = setup()
    const t1 = billProgress({ projectId: project.id, description: 'Termin 1', percent: '10' })
    postInvoice({ invoiceId: t1.invoiceId, postedByUserId: null })

    const s = createSupplier({ code: 'S1', name: 'Toko Bangunan', createdByUserId: null })
    const semen = createItem({ sku: 'SEMEN', name: 'Semen', createdByUserId: null })
    const tukang = createItem({
      sku: 'TUKANG',
      name: 'Upah tukang',
      itemType: 'service',
      expenseAccountId: requireSystemAccount('5800'),
      createdByUserId: null,
    })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [
        { itemId: semen.id, qty: '40', unitCost: '60000', taxRate: '0' },
        { itemId: tukang.id, qty: '1', unitCost: '4000000', taxRate: '0' },
      ],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    linkDocument({ projectId: project.id, docType: 'vendor_bill', docId: bill.id })

    // Revenue 9,500,000 (10% − 5% retention); costs 2,400,000 materials + 4,000,000 labour.
    expect(getProject(project.id)).toMatchObject({
      revenue: '9500000.0000',
      costs: '6400000.0000',
      profit: '3100000.0000',
    })
    expect(
      getProject(project.id)
        .documents.map((d) => d.docType)
        .sort()
    ).toEqual(['sales_invoice', 'vendor_bill'])

    voidVendorBill({ billId: bill.id, voidedByUserId: null })
    expect(getProject(project.id).costs).toBe('0.0000')

    // An invoice for another customer cannot be linked.
    const other = createCustomer({ code: 'C2', name: 'PT Lain', createdByUserId: null })
    const foreign = createInvoice({
      customerId: other.id,
      currencyCode: 'IDR',
      lines: [{ itemId: tukang.id, qty: '1', unitPrice: '1', taxRate: '0' }],
      createdByUserId: null,
    })
    expect(() =>
      linkDocument({ projectId: project.id, docType: 'sales_invoice', docId: foreign.id })
    ).toThrow(/invoice_customer_differs/)
    expect(c.id).toBeTruthy()
  })

  it('projects: channels need only a signed-in user', () => {
    expect(policyFor('projects:list')).toBe('authenticated')
  })
})
