/**
 * The two project modules on top of the shared basics:
 *   - Projects (services): team rates, timesheets, invoice from hours and
 *     re-billable expenses, retainer, milestones, PPh 23 withheld;
 *   - Construction: down payment recovered by termins, change orders,
 *     RAB budget vs actual, materials issued to site, PPh 4(2).
 * Both kinds work on every install.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { policyFor } from '../src/main/auth/ipc-policy'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
} from '../src/main/inventory/service'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import {
  addChangeOrder,
  billDownPayment,
  budgetVsActual,
  deleteChangeOrder,
  saveBudgetLine,
} from '../src/main/projects/construction'
import {
  addExpense,
  billMilestone,
  billProgress,
  createProject,
  deleteTask,
  getProject,
  issueMaterial,
  linkDocument,
  recordProjectWithholding,
  saveTask,
  voidCost,
} from '../src/main/projects/service'
import {
  billRetainer,
  billTime,
  listTime,
  logTime,
  saveMember,
  unbilled,
} from '../src/main/projects/services'
import { createVendorBill, postVendorBill } from '../src/main/purchasing/service'
import { getInvoice, getInvoiceLines, postInvoice, voidInvoice } from '../src/main/sales/service'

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

function balance(code: string): number {
  const row = getDb()
    .prepare(
      `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS b
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE a.code = ? AND e.deleted_at IS NULL`
    )
    .get(code) as { b: number | null }
  return Math.round(row.b ?? 0)
}

const DAY = Math.floor(Date.UTC(2026, 10, 3) / 1000)

describe('services projects', () => {
  it('invoices hours × rate plus re-billable expenses; a voided invoice frees them again', () => {
    const c = createCustomer({ code: 'C1', name: 'PT Klien Digital', createdByUserId: null })
    const p = createProject({
      kind: 'services',
      name: 'Aplikasi Kasir',
      customerId: c.id,
      contractValue: '0',
      billingType: 'time',
      taxRate: '11',
    })
    expect(p.code).toBe('PRJ-0001')
    const sr = saveMember({
      projectId: p.id,
      name: 'Andi',
      role: 'Senior Dev',
      billRate: '500000',
      costRate: '200000',
    })
    const jr = saveMember({ projectId: p.id, name: 'Budi', billRate: '250000', costRate: '100000' })
    logTime({ projectId: p.id, memberId: sr.id, date: DAY, hours: '6', description: 'API' })
    logTime({ projectId: p.id, memberId: sr.id, date: DAY, hours: '2' })
    logTime({ projectId: p.id, memberId: jr.id, date: DAY, hours: '4' })
    logTime({ projectId: p.id, memberId: jr.id, date: DAY, hours: '3', billable: false })
    addExpense({
      projectId: p.id,
      date: DAY,
      description: 'Server cloud',
      amount: '750000',
      category: 'overhead',
      cashAccountCode: '1110',
      rebillable: true,
    })
    // 8h × 500k + 4h × 250k = 5,000,000; + 750k expense.
    expect(unbilled(p.id)).toMatchObject({
      hours: '12.00',
      timeAmount: '5000000.0000',
      expenses: '750000.0000',
    })

    const billing = billTime({ projectId: p.id, includeExpenses: true })
    expect(billing).toMatchObject({ kind: 'time', gross: '5750000.0000' })
    const lines = getInvoiceLines(billing.invoiceId)
    expect(lines.map((l) => [l.qty, l.unitPrice])).toEqual([
      ['8.0000', '500000.0000'],
      ['4.0000', '250000.0000'],
      ['1.0000', '750000.0000'],
    ])
    expect(unbilled(p.id).total).toBe('0.0000')
    expect(() => billTime({ projectId: p.id })).toThrow(/nothing_to_bill/)

    // Labour cost: 10h... (8 × 200k + 7 × 100k) = 2,300,000 (non-billable hours cost too).
    const s = getProject(p.id)
    expect(s.labourCost).toBe('2300000.0000')

    postInvoice({ invoiceId: billing.invoiceId, postedByUserId: null })
    voidInvoice({ invoiceId: billing.invoiceId, voidedByUserId: null })
    expect(unbilled(p.id).total).toBe('5750000.0000')
    expect(listTime(p.id).every((t) => t.invoiceId === null)).toBe(true)
  })

  it('retainer and milestones; PPh 23 withheld settles part of the invoice', () => {
    const c = createCustomer({ code: 'C1', name: 'PT Klien', createdByUserId: null })
    const p = createProject({
      kind: 'services',
      name: 'Website',
      customerId: c.id,
      contractValue: '20000000',
      billingType: 'fixed',
      withholdingRate: '2',
      retainerAmount: '3000000',
    })
    const ms = saveTask({
      projectId: p.id,
      title: 'Desain disetujui',
      isMilestone: true,
      amount: '8000000',
    })
    saveTask({ projectId: p.id, title: 'Riset', status: 'done' })
    const billed = billMilestone({ projectId: p.id, taskId: ms.id })
    expect(billed).toMatchObject({ kind: 'progress', gross: '8000000.0000' })
    expect(() => billMilestone({ projectId: p.id, taskId: ms.id })).toThrow(/already_billed/)
    expect(() => deleteTask({ projectId: p.id, id: ms.id })).toThrow(/already_billed/)
    expect(getProject(p.id)).toMatchObject({ billedPct: '40.00', tasksDone: 1, tasksTotal: 2 })

    postInvoice({ invoiceId: billed.invoiceId, postedByUserId: null })
    // 2% of the 8,000,000 subtotal = 160,000 → Dr 1420 / Cr AR.
    recordProjectWithholding({ projectId: p.id, invoiceId: billed.invoiceId })
    expect(balance('1420')).toBe(160000)
    const doc = getProject(p.id).documents.find((d) => d.docId === billed.invoiceId)
    expect(doc).toMatchObject({ withheld: '160000.0000' })
    // Invoice total 8,880,000 (PPN 11%) − 160,000 withheld.
    expect(doc?.balance).toBe('8720000.0000')

    const r = billRetainer({ projectId: p.id, description: 'Retainer Nov 2026' })
    expect(r).toMatchObject({ kind: 'retainer', gross: '3000000.0000' })
    // A retainer does not count toward the contract.
    expect(getProject(p.id).billedPct).toBe('40.00')
  })
})

describe('construction projects', () => {
  function setup() {
    const c = createCustomer({ code: 'C1', name: 'PT Pemilik', createdByUserId: null })
    const p = createProject({
      kind: 'construction',
      name: 'Gudang Cikarang',
      customerId: c.id,
      contractValue: '1000000000',
      retentionPct: '5',
      downPaymentPct: '20',
      withholdingRate: '2.65',
    })
    return { c, p }
  }

  it('down payment first, then each termin deducts its share', () => {
    const { p } = setup()
    expect(p.code).toBe('KON-0001')
    expect(() => billProgress({ projectId: p.id, description: 'x', percent: '200' })).toThrow()
    const dp = billDownPayment({ projectId: p.id })
    expect(dp).toMatchObject({ kind: 'down_payment', gross: '200000000.0000' })
    expect(() => billDownPayment({ projectId: p.id })).toThrow(/already_billed/)

    const t1 = billProgress({ projectId: p.id, description: 'Termin 1', percent: '40' })
    // Gross 400m − 5% retention 20m − 20% DP 80m = 300m.
    expect(t1).toMatchObject({ retention: '20000000.0000', dpRecovery: '80000000.0000' })
    expect(getInvoice(t1.invoiceId)?.subtotal).toBe('300000000.0000')
    billProgress({ projectId: p.id, description: 'Termin 2', percent: '60' })
    expect(getProject(p.id)).toMatchObject({
      billedPct: '100.00',
      downPaymentBilled: '200000000.0000',
      downPaymentOutstanding: '0.0000',
      retentionHeld: '50000000.0000',
    })
  })

  it('change orders move the contract; billing follows the new total', () => {
    const { p } = setup()
    billProgress({ projectId: p.id, description: 'Termin 1', percent: '100' })
    expect(() => billProgress({ projectId: p.id, description: 'x', amount: '1' })).toThrow(
      /exceeds/
    )
    const co = addChangeOrder({
      projectId: p.id,
      date: DAY,
      description: 'Tambah kanopi',
      amount: '50000000',
      budgetAmount: '35000000',
    })
    expect(co.number).toBe('CO-001')
    expect(getProject(p.id)).toMatchObject({
      contractTotal: '1050000000.0000',
      changeOrdersTotal: '50000000.0000',
    })
    billProgress({ projectId: p.id, description: 'Addendum', amount: '50000000' })
    // Removing it now would leave the contract below what was billed.
    expect(() => deleteChangeOrder({ projectId: p.id, id: co.id })).toThrow(/below_billed/)
    expect(() =>
      addChangeOrder({
        projectId: p.id,
        date: DAY,
        description: 'Kurang',
        amount: '1',
        deduct: true,
      })
    ).toThrow(/below_billed/)
  })

  it('RAB vs actual: materials issued, expenses and linked bills by category', () => {
    const { p } = setup()
    saveBudgetLine({
      projectId: p.id,
      category: 'material',
      description: 'Semen',
      qty: '1000',
      unit: 'sak',
      unitCost: '65000',
    })
    saveBudgetLine({
      projectId: p.id,
      category: 'labour',
      description: 'Tukang',
      qty: '1',
      unitCost: '120000000',
    })
    const semen = createItem({ sku: 'SEMEN', name: 'Semen', createdByUserId: null })
    receiveStock({
      itemId: semen.id,
      warehouseId: ensureDefaultWarehouse().id,
      qty: '500',
      unitCost: '60000',
      createdByUserId: null,
    })
    const issued = issueMaterial({ projectId: p.id, date: DAY, itemId: semen.id, qty: '200' })
    expect(issued).toMatchObject({ amount: '12000000.0000', category: 'material' })
    expect(balance('5150')).toBe(12000000)
    expect(getStockLevel(semen.id, ensureDefaultWarehouse().id)?.qty).toBe('300.0000')

    addExpense({
      projectId: p.id,
      date: DAY,
      description: 'Upah mingguan',
      amount: '15000000',
      category: 'labour',
      cashAccountCode: '1100',
    })
    const s = createSupplier({ code: 'S1', name: 'CV Sub', createdByUserId: null })
    const jasa = createItem({
      sku: 'SUB',
      name: 'Subkon',
      itemType: 'service',
      createdByUserId: null,
    })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [{ itemId: jasa.id, qty: '1', unitCost: '40000000', taxRate: '0' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    linkDocument({
      projectId: p.id,
      docType: 'vendor_bill',
      docId: bill.id,
      category: 'subcontract',
    })

    const rows = Object.fromEntries(budgetVsActual(p.id).map((r) => [r.category, r]))
    expect(rows.material).toMatchObject({
      budget: '65000000.0000',
      actual: '12000000.0000',
      usedPct: '18.5',
    })
    expect(rows.labour).toMatchObject({ actual: '15000000.0000', usedPct: '12.5' })
    expect(rows.subcontract).toMatchObject({ budget: '0.0000', actual: '40000000.0000' })
    expect(getProject(p.id)).toMatchObject({
      budgetTotal: '185000000.0000',
      costs: '67000000.0000',
    })

    // Voiding the issue returns the stock and reverses the cost.
    voidCost({ projectId: p.id, id: issued.id })
    expect(getStockLevel(semen.id, ensureDefaultWarehouse().id)?.qty).toBe('500.0000')
    // Only the labour expense is left on Beban Proyek.
    expect(balance('5150')).toBe(15000000)
  })

  it('PPh 4(2) withheld is a final tax expense of the project', () => {
    const { p } = setup()
    const t = billProgress({ projectId: p.id, description: 'Termin 1', percent: '10' })
    postInvoice({ invoiceId: t.invoiceId, postedByUserId: null })
    // Subtotal 95,000,000 × 2.65% = 2,517,500 → Dr 5810.
    recordProjectWithholding({ projectId: p.id, invoiceId: t.invoiceId })
    expect(balance('5810')).toBe(2517500)
    expect(getProject(p.id).costs).toBe('2517500.0000')
  })
})

describe('availability', () => {
  it('both kinds can be created; the channels need only a signed-in user', () => {
    const c = createCustomer({ code: 'C1', name: 'PT A', createdByUserId: null })
    createProject({ kind: 'construction', name: 'site', customerId: c.id, contractValue: '1' })
    createProject({ kind: 'services', name: 'ok', customerId: c.id, contractValue: '1' })

    expect(policyFor('projects:get')).toBe('authenticated')
    expect(policyFor('services:billTime')).toBe('authenticated')
    expect(policyFor('construction:get')).toBe('authenticated')
  })
})
