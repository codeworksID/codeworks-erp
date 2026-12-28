/**
 * Development demo dataset (unpackaged builds only — see `src/main/index.ts`).
 *
 * Fills a fresh dev database with a realistic Indonesian SMB (an office /
 * IT supplies distributor): suppliers (pemasok), customers (pelanggan),
 * items, ~6 months of purchase orders → vendor bills → payments, quotes →
 * sales orders → invoices → payments (incl. partial, overdue, draft and
 * USD documents), plus owner capital, salary and overhead journals.
 *
 * Everything goes through the real services, so document numbers, stock
 * movements, moving-average cost, PPN and the general ledger are exactly
 * what a user would have produced by hand. History is created by running
 * each step with a simulated clock (`Date.now` pinned to the step's date);
 * the whole seed is synchronous, so nothing else runs in between.
 *
 * Idempotent: a `dev.demo_seed_version` settings row marks completion.
 * Never import this from code that runs in packaged builds.
 */
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { getAccount, postJournalEntry } from '../accounting/service'
import { updateCompanyProfile } from '../company/service'
import { setManualRate } from '../fx/rates'
import {
  createAdjustment,
  createTransfer,
  createWarehouse,
  postAdjustment,
  postTransfer,
} from '../inventory/operations'
import { createItem, ensureDefaultWarehouse, updateItem } from '../inventory/service'
import { createCustomer, createSupplier, updateCustomer, updateSupplier } from '../masters/service'
import { createDebitNote, postDebitNote } from '../purchasing/debit-notes'
import {
  createPurchaseOrder,
  createVendorBill,
  postVendorBill,
  recordPaymentMade,
  updatePurchaseOrderStatus,
} from '../purchasing/service'
import { createRecurring } from '../recurring/service'
import { createCreditNote, postCreditNote } from '../sales/credit-notes'
import {
  createInvoice,
  createQuote,
  createSalesOrder,
  deleteQuote,
  postInvoice,
  recordPayment,
  updateQuoteStatus,
  updateSalesOrderStatus,
  voidInvoice,
} from '../sales/service'

export const DEMO_SEED_VERSION = '3'
const MARKER_KEY = 'dev.demo_seed_version'
const DAY_MS = 86_400_000
const PPN = '11'

// ── master data ─────────────────────────────────────────────────────────

/** Payment terms (days) per party key; unlisted ⇒ default 30. */
const PAYMENT_TERMS: Record<string, number> = {
  sinar: 45,
  global: 30,
  kertas: 14,
  furnitur: 60,
  berkah: 7,
  shenzhen: 30,
  maju: 45,
  karya: 30,
  nusantara: 30,
  rejeki: 7,
  cendekia: 60,
  sehat: 14,
  bintang: 30,
  lumen: 45,
}

/** Low-stock thresholds per item key. */
const MIN_QTY: Record<string, string> = {
  laptop: '5',
  monitor: '5',
  printer: '4',
  kertas: '100',
  tinta: '10',
  ssd: '10',
  webcam: '10',
}

const SUPPLIERS = [
  {
    key: 'sinar',
    name: 'PT Sinar Jaya Elektronik',
    email: 'sales@sinarjaya-elektronik.co.id',
    phone: '021-6230-1188',
    address: 'Jl. Mangga Dua Raya No. 18, Jakarta Utara 14430',
    taxId: '01.234.567.8-041.000',
    currency: 'IDR',
  },
  {
    key: 'kertas',
    name: 'CV Mitra Kertas Nusantara',
    email: 'order@mitrakertas.co.id',
    phone: '022-7301-552',
    address: 'Jl. Soekarno-Hatta No. 221, Bandung 40286',
    taxId: '02.345.678.9-423.000',
    currency: 'IDR',
  },
  {
    key: 'global',
    name: 'PT Global Tekno Distribusi',
    email: 'procurement@globaltekno.id',
    phone: '021-5890-7700',
    address: 'Kawasan Industri Pulogadung Blok C-12, Jakarta Timur 13920',
    taxId: '03.456.789.0-003.000',
    currency: 'IDR',
  },
  {
    key: 'furnitur',
    name: 'PT Indo Furnitur Prima',
    email: 'cs@indofurniturprima.com',
    phone: '0291-591-234',
    address: 'Jl. Raya Jepara-Kudus Km 5, Jepara 59462',
    taxId: '04.567.890.1-516.000',
    currency: 'IDR',
  },
  {
    key: 'berkah',
    name: 'UD Berkah Abadi',
    email: 'berkahabadi@example.com',
    phone: '031-532-9087',
    address: 'Jl. Kapasan No. 77, Surabaya 60141',
    taxId: '05.678.901.2-614.000',
    currency: 'IDR',
  },
  {
    key: 'shenzhen',
    name: 'Shenzhen Brightway Trading Co., Ltd.',
    email: 'export@brightway-trading.cn',
    phone: '+86 755 8832 1100',
    address: 'Futian District, Shenzhen, Guangdong 518000, China',
    taxId: '',
    currency: 'USD',
  },
] as const

const CUSTOMERS = [
  {
    key: 'maju',
    name: 'PT Maju Bersama Sejahtera',
    email: 'finance@majubersama.co.id',
    phone: '021-2940-5511',
    address: 'Menara Sudirman Lt. 12, Jl. Jend. Sudirman Kav. 60, Jakarta Selatan 12190',
    taxId: '01.987.654.3-012.000',
    currency: 'IDR',
  },
  {
    key: 'karya',
    name: 'CV Karya Mandiri',
    email: 'admin@karyamandiri.id',
    phone: '0274-563-210',
    address: 'Jl. Kaliurang Km 7 No. 12, Sleman, Yogyakarta 55581',
    taxId: '02.876.543.2-542.000',
    currency: 'IDR',
  },
  {
    key: 'nusantara',
    name: 'PT Nusantara Digital Solusi',
    email: 'ap@nusantaradigital.com',
    phone: '021-3001-8899',
    address: 'Jl. TB Simatupang No. 41, Jakarta Selatan 12560',
    taxId: '03.765.432.1-017.000',
    currency: 'IDR',
  },
  {
    key: 'rejeki',
    name: 'Toko Sumber Rejeki',
    email: 'sumberrejeki@example.com',
    phone: '0341-358-776',
    address: 'Jl. Pasar Besar No. 9, Malang 65119',
    taxId: '',
    currency: 'IDR',
  },
  {
    key: 'cendekia',
    name: 'Yayasan Pendidikan Cendekia',
    email: 'keuangan@cendekia.sch.id',
    phone: '061-845-1290',
    address: 'Jl. Gatot Subroto No. 150, Medan 20118',
    taxId: '04.654.321.0-121.000',
    currency: 'IDR',
  },
  {
    key: 'sehat',
    name: 'Klinik Sehat Sentosa',
    email: 'admin@kliniksehatsentosa.id',
    phone: '0361-224-517',
    address: 'Jl. Teuku Umar No. 88, Denpasar, Bali 80114',
    taxId: '05.543.210.9-901.000',
    currency: 'IDR',
  },
  {
    key: 'bintang',
    name: 'PT Bintang Logistik Indonesia',
    email: 'purchasing@bintanglogistik.co.id',
    phone: '021-4585-3300',
    address: 'Jl. Yos Sudarso Kav. 30, Tanjung Priok, Jakarta Utara 14320',
    taxId: '06.432.109.8-045.000',
    currency: 'IDR',
  },
  {
    key: 'lumen',
    name: 'Lumen Asia Pte. Ltd.',
    email: 'accounts@lumen-asia.sg',
    phone: '+65 6221 4870',
    address: '80 Robinson Road #10-01, Singapore 068898',
    taxId: '',
    currency: 'USD',
  },
] as const

const ITEMS = [
  {
    key: 'laptop',
    sku: 'LTP-TP-E14',
    name: 'Laptop Lenovo ThinkPad E14 Gen 5',
    uom: 'unit',
    cost: '11500000',
    price: '13990000',
  },
  {
    key: 'monitor',
    sku: 'MON-DL-24',
    name: 'Monitor Dell 24" P2423H',
    uom: 'unit',
    cost: '2650000',
    price: '3299000',
  },
  {
    key: 'keyboard',
    sku: 'KBD-LG-MK2',
    name: 'Keyboard + Mouse Logitech MK270',
    uom: 'set',
    cost: '285000',
    price: '389000',
  },
  {
    key: 'printer',
    sku: 'PRN-EP-L32',
    name: 'Printer Epson EcoTank L3210',
    uom: 'unit',
    cost: '2150000',
    price: '2649000',
  },
  {
    key: 'tinta',
    sku: 'INK-EP-003',
    name: 'Tinta Epson 003 (4 warna)',
    uom: 'set',
    cost: '310000',
    price: '420000',
  },
  {
    key: 'kertas',
    sku: 'PPR-A4-70',
    name: 'Kertas HVS A4 70gsm',
    uom: 'rim',
    cost: '41500',
    price: '52000',
  },
  {
    key: 'router',
    sku: 'NET-TP-AX',
    name: 'Router TP-Link Archer AX23',
    uom: 'unit',
    cost: '890000',
    price: '1150000',
  },
  {
    key: 'kabel',
    sku: 'NET-C6-305',
    name: 'Kabel LAN Cat6 UTP 305m',
    uom: 'roll',
    cost: '1350000',
    price: '1750000',
  },
  {
    key: 'ssd',
    sku: 'SSD-SS-512',
    name: 'SSD Samsung 980 NVMe 512GB',
    uom: 'unit',
    cost: '720000',
    price: '949000',
  },
  {
    key: 'meja',
    sku: 'FRN-DSK-120',
    name: 'Meja Kantor 120x60 cm',
    uom: 'unit',
    cost: '1150000',
    price: '1590000',
  },
  {
    key: 'kursi',
    sku: 'FRN-CHR-ERG',
    name: 'Kursi Kantor Ergonomis',
    uom: 'unit',
    cost: '1450000',
    price: '1990000',
  },
  // Imported from Shenzhen in USD (the purchase lines pass the USD cost).
  {
    key: 'webcam',
    sku: 'CAM-LG-C920',
    name: 'Webcam Logitech C920 HD Pro',
    uom: 'unit',
    cost: '730000',
    price: '1290000',
  },
] as const

type ItemKey = (typeof ITEMS)[number]['key']
type SupplierKey = (typeof SUPPLIERS)[number]['key']
type CustomerKey = (typeof CUSTOMERS)[number]['key']

// ── helpers ─────────────────────────────────────────────────────────────

/** Run `fn` with `Date.now()` pinned to `daysAgo` days before the real now. */
function at<T>(realNow: number, daysAgo: number, fn: () => T): T {
  const original = Date.now
  const pinned = realNow - daysAgo * DAY_MS
  Date.now = () => pinned
  try {
    return fn()
  } finally {
    Date.now = original
  }
}

function epochDaysAgo(realNow: number, daysAgo: number): number {
  return Math.floor((realNow - daysAgo * DAY_MS) / 1000)
}

function localDate(realNow: number, daysAgo: number): string {
  const d = new Date(realNow - daysAgo * DAY_MS)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function seededVersion(db: Database.Database): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(MARKER_KEY) as
    | { value: string | null }
    | undefined
  return row?.value ?? null
}

export function isDemoSeeded(db: Database.Database): boolean {
  return seededVersion(db) === DEMO_SEED_VERSION
}

export interface DemoSeedResult {
  seeded: boolean
  counts?: Record<string, number>
}

/**
 * Seed the demo dataset once. `actorUserId` attributes every document and
 * audit row (the dev admin). Runs inside one transaction: a failure leaves
 * the database exactly as it was.
 */
export function seedDemoData(
  db: Database.Database,
  actorUserId: string | null,
  realNow: number = Date.now()
): DemoSeedResult {
  const version = seededVersion(db)
  if (version === DEMO_SEED_VERSION) return { seeded: false }
  const counts: Record<string, number> = {}
  const bump = (k: string): void => {
    counts[k] = (counts[k] ?? 0) + 1
  }

  db.transaction(() => {
    const actor = actorUserId
    ensureDefaultWarehouse()
    if (version === '1' || version === '2') {
      // Core data already exists: only add the features newer than `version`.
      if (version === '1') seedV2Extras(db, actor, realNow, counts)
      seedV3Extras(db, realNow, counts)
      writeMarker(db, actor, realNow)
      return
    }

    // FX: USD → IDR history (the USD documents below lock these).
    for (const [daysAgo, rate] of [
      [200, '16050'],
      [120, '16180'],
      [60, '16320'],
      [10, '16250'],
    ] as const) {
      const res = setManualRate({
        base: 'USD',
        quote: 'IDR',
        rate,
        date: localDate(realNow, daysAgo),
      })
      if (!res.ok) throw new Error(`demo seed fx: ${res.message}`)
    }

    // Masters (created ~6.5 months ago so they predate every document).
    const supplier = {} as Record<SupplierKey, string>
    const customer = {} as Record<CustomerKey, string>
    const item = {} as Record<ItemKey, string>
    at(realNow, 195, () => {
      for (const s of SUPPLIERS) {
        supplier[s.key] = createSupplier({
          name: s.name,
          email: s.email,
          phone: s.phone,
          address: s.address,
          defaultCurrency: s.currency,
          paymentTermsDays: PAYMENT_TERMS[s.key] ?? null,
          ...(s.taxId ? { taxId: s.taxId } : {}),
          createdByUserId: actor,
        }).id
        bump('suppliers')
      }
      for (const c of CUSTOMERS) {
        customer[c.key] = createCustomer({
          name: c.name,
          email: c.email,
          phone: c.phone,
          address: c.address,
          defaultCurrency: c.currency,
          paymentTermsDays: PAYMENT_TERMS[c.key] ?? null,
          ...(c.taxId ? { taxId: c.taxId } : {}),
          createdByUserId: actor,
        }).id
        bump('customers')
      }
      for (const it of ITEMS) {
        const existing = db
          .prepare('SELECT id FROM items WHERE sku = ? AND deleted_at IS NULL')
          .get(it.sku) as { id: string } | undefined
        item[it.key] =
          existing?.id ??
          createItem({
            sku: it.sku,
            name: it.name,
            uom: it.uom,
            defaultCost: it.cost,
            sellPrice: it.price,
            minQty: MIN_QTY[it.key] ?? null,
            createdByUserId: actor,
          }).id
        bump('items')
      }
    })
    const itemInfo = (key: ItemKey) => ITEMS.find((i) => i.key === key) as (typeof ITEMS)[number]

    // Owner capital into the bank.
    const acc = (code: string): string => {
      const a = getAccount(code)
      if (!a) throw new Error(`demo seed: account ${code} missing`)
      return a.id
    }
    postJournalEntry({
      tsUtc: epochDaysAgo(realNow, 192),
      memo: 'Setoran modal awal pemilik',
      lines: [
        { accountId: acc('1110'), debit: '750000000', credit: '0', currencyCode: 'IDR' },
        { accountId: acc('3100'), debit: '0', credit: '750000000', currencyCode: 'IDR' },
      ],
      postedByUserId: actor,
    })
    bump('journals')

    // ── purchasing: PO → sent → confirmed → bill → post → pay ──────────
    type BuyLine = { item: ItemKey; qty: number; cost?: string }
    const buy = (
      daysAgo: number,
      sup: SupplierKey,
      lines: BuyLine[],
      opts: { pay?: 'full' | 'partial' | 'none'; payAfterDays?: number; dueDays?: number } = {}
    ): void => {
      const currency = SUPPLIERS.find((s) => s.key === sup)?.currency ?? 'IDR'
      const docLines = lines.map((l) => ({
        itemId: item[l.item],
        description: itemInfo(l.item).name,
        qty: String(l.qty),
        unitPrice: l.cost ?? itemInfo(l.item).cost,
        taxRate: currency === 'IDR' ? PPN : '0',
      }))
      const po = at(realNow, daysAgo, () =>
        createPurchaseOrder({
          supplierId: supplier[sup],
          currencyCode: currency,
          lines: docLines,
          createdByUserId: actor,
        })
      )
      bump('purchaseOrders')
      at(realNow, daysAgo, () => updatePurchaseOrderStatus(po.id, 'sent'))
      at(realNow, daysAgo - 1, () => updatePurchaseOrderStatus(po.id, 'confirmed'))
      const billDay = daysAgo - 3
      const bill = at(realNow, billDay, () =>
        createVendorBill({
          supplierId: supplier[sup],
          currencyCode: currency,
          purchaseOrderId: po.id,
          lines: lines.map((l) => ({
            itemId: item[l.item],
            qty: String(l.qty),
            unitCost: l.cost ?? itemInfo(l.item).cost,
            taxRate: currency === 'IDR' ? PPN : '0',
          })),
          dueAtUtc: epochDaysAgo(realNow, billDay - (opts.dueDays ?? 30)),
          createdByUserId: actor,
        })
      )
      at(realNow, billDay, () => postVendorBill({ billId: bill.id, postedByUserId: actor }))
      bump('vendorBills')
      const pay = opts.pay ?? 'full'
      if (pay === 'none') return
      const payDay = Math.max(0, billDay - (opts.payAfterDays ?? 20))
      const amount =
        pay === 'full' ? bill.total : new Decimal(bill.total).div(2).toDecimalPlaces(2).toString()
      at(realNow, payDay, () =>
        recordPaymentMade({
          supplierId: supplier[sup],
          billId: bill.id,
          amount,
          currencyCode: currency,
          method: 'transfer',
          reference: `TRF-OUT-${bill.documentNumber ?? bill.id}`,
          paidByUserId: actor,
        })
      )
      bump('paymentsMade')
    }

    buy(186, 'sinar', [
      { item: 'laptop', qty: 15 },
      { item: 'monitor', qty: 20 },
    ])
    buy(184, 'global', [
      { item: 'router', qty: 25 },
      { item: 'kabel', qty: 10 },
      { item: 'ssd', qty: 30 },
    ])
    buy(182, 'kertas', [
      { item: 'kertas', qty: 400 },
      { item: 'tinta', qty: 40 },
    ])
    buy(180, 'furnitur', [
      { item: 'meja', qty: 20 },
      { item: 'kursi', qty: 25 },
    ])
    buy(178, 'berkah', [
      { item: 'keyboard', qty: 60 },
      { item: 'printer', qty: 12 },
    ])
    buy(150, 'shenzhen', [{ item: 'webcam', qty: 40, cost: '45' }], { payAfterDays: 25 })
    buy(130, 'sinar', [
      { item: 'laptop', qty: 12, cost: '11350000' },
      { item: 'monitor', qty: 15 },
    ])
    buy(105, 'kertas', [
      { item: 'kertas', qty: 300 },
      { item: 'tinta', qty: 30 },
    ])
    buy(90, 'global', [
      { item: 'ssd', qty: 25, cost: '700000' },
      { item: 'router', qty: 15 },
    ])
    buy(70, 'berkah', [
      { item: 'keyboard', qty: 40 },
      { item: 'printer', qty: 8 },
    ])
    buy(
      55,
      'furnitur',
      [
        { item: 'kursi', qty: 15 },
        { item: 'meja', qty: 10 },
      ],
      { pay: 'partial' }
    )
    buy(40, 'sinar', [{ item: 'laptop', qty: 10, cost: '11600000' }], {
      pay: 'partial',
      payAfterDays: 10,
    })
    buy(28, 'shenzhen', [{ item: 'webcam', qty: 30, cost: '44' }], { pay: 'none' })
    buy(18, 'kertas', [{ item: 'kertas', qty: 250 }], { pay: 'none' })
    buy(
      9,
      'global',
      [
        { item: 'kabel', qty: 8 },
        { item: 'ssd', qty: 20 },
      ],
      { pay: 'none' }
    )

    // Open POs in various states (no bill yet).
    const openPo = (
      daysAgo: number,
      sup: SupplierKey,
      lines: BuyLine[],
      status: 'draft' | 'sent' | 'confirmed' | 'cancelled'
    ): void => {
      const po = at(realNow, daysAgo, () =>
        createPurchaseOrder({
          supplierId: supplier[sup],
          currencyCode: 'IDR',
          lines: lines.map((l) => ({
            itemId: item[l.item],
            description: itemInfo(l.item).name,
            qty: String(l.qty),
            unitPrice: l.cost ?? itemInfo(l.item).cost,
            taxRate: PPN,
          })),
          createdByUserId: actor,
        })
      )
      bump('purchaseOrders')
      const path: Record<typeof status, Array<'sent' | 'confirmed' | 'cancelled'>> = {
        draft: [],
        sent: ['sent'],
        confirmed: ['sent', 'confirmed'],
        cancelled: ['cancelled'],
      }
      for (const s of path[status]) at(realNow, daysAgo, () => updatePurchaseOrderStatus(po.id, s))
    }
    openPo(6, 'sinar', [{ item: 'monitor', qty: 10 }], 'confirmed')
    openPo(4, 'furnitur', [{ item: 'kursi', qty: 10 }], 'sent')
    openPo(
      2,
      'berkah',
      [
        { item: 'printer', qty: 6 },
        { item: 'keyboard', qty: 30 },
      ],
      'draft'
    )
    openPo(35, 'global', [{ item: 'router', qty: 50 }], 'cancelled')

    // ── sales: quote → SO → invoice → post → pay ───────────────────────
    type SellLine = { item: ItemKey; qty: number; price?: string }
    const lineInputs = (lines: SellLine[], currency: string) =>
      lines.map((l) => ({
        itemId: item[l.item],
        description: itemInfo(l.item).name,
        qty: String(l.qty),
        unitPrice: l.price ?? itemInfo(l.item).price,
        taxRate: currency === 'IDR' ? PPN : '0',
      }))

    const sell = (
      daysAgo: number,
      cust: CustomerKey,
      lines: SellLine[],
      opts: {
        via?: 'quote' | 'order' | 'direct'
        pay?: 'full' | 'partial' | 'none'
        payAfterDays?: number
        dueDays?: number
        method?: string
      } = {}
    ): void => {
      const currency = CUSTOMERS.find((c) => c.key === cust)?.currency ?? 'IDR'
      const via = opts.via ?? 'order'
      let salesOrderId: string | undefined
      let salesQuoteId: string | undefined
      if (via === 'quote') {
        const q = at(realNow, daysAgo + 5, () =>
          createQuote({
            customerId: customer[cust],
            currencyCode: currency,
            lines: lineInputs(lines, currency),
            createdByUserId: actor,
          })
        )
        bump('quotes')
        at(realNow, daysAgo + 4, () => updateQuoteStatus(q.id, 'sent'))
        at(realNow, daysAgo + 1, () => updateQuoteStatus(q.id, 'accepted'))
        salesQuoteId = q.id
      } else if (via === 'order') {
        const so = at(realNow, daysAgo + 2, () =>
          createSalesOrder({
            customerId: customer[cust],
            currencyCode: currency,
            lines: lineInputs(lines, currency),
            createdByUserId: actor,
          })
        )
        bump('salesOrders')
        at(realNow, daysAgo + 1, () => updateSalesOrderStatus(so.id, 'confirmed'))
        salesOrderId = so.id
      }
      const inv = at(realNow, daysAgo, () =>
        createInvoice({
          customerId: customer[cust],
          currencyCode: currency,
          ...(salesOrderId ? { salesOrderId } : {}),
          ...(salesQuoteId ? { salesQuoteId } : {}),
          lines: lines.map((l) => ({
            itemId: item[l.item],
            qty: String(l.qty),
            unitPrice: l.price ?? itemInfo(l.item).price,
            taxRate: currency === 'IDR' ? PPN : '0',
          })),
          dueAtUtc: epochDaysAgo(realNow, daysAgo - (opts.dueDays ?? 30)),
          createdByUserId: actor,
        })
      )
      at(realNow, daysAgo, () => postInvoice({ invoiceId: inv.id, postedByUserId: actor }))
      bump('invoices')
      const pay = opts.pay ?? 'full'
      if (pay === 'none') return
      const payDay = Math.max(0, daysAgo - (opts.payAfterDays ?? 21))
      const amount =
        pay === 'full' ? inv.total : new Decimal(inv.total).mul('0.4').toDecimalPlaces(2).toString()
      at(realNow, payDay, () =>
        recordPayment({
          customerId: customer[cust],
          invoiceId: inv.id,
          amount,
          currencyCode: currency,
          method: opts.method ?? 'transfer',
          reference: `TRF-IN-${inv.documentNumber ?? inv.id}`,
          paidByUserId: actor,
        })
      )
      bump('paymentsReceived')
    }

    // ~6 months of paid history (dashboard revenue trend).
    sell(
      176,
      'maju',
      [
        { item: 'laptop', qty: 5 },
        { item: 'monitor', qty: 5 },
        { item: 'keyboard', qty: 5 },
      ],
      { via: 'quote' }
    )
    sell(
      170,
      'rejeki',
      [
        { item: 'kertas', qty: 80 },
        { item: 'tinta', qty: 6 },
      ],
      { via: 'direct', method: 'cash', payAfterDays: 0 }
    )
    sell(165, 'cendekia', [
      { item: 'meja', qty: 8 },
      { item: 'kursi', qty: 8 },
    ])
    sell(158, 'nusantara', [
      { item: 'router', qty: 6 },
      { item: 'kabel', qty: 3 },
      { item: 'ssd', qty: 8 },
    ])
    sell(150, 'sehat', [
      { item: 'printer', qty: 3 },
      { item: 'tinta', qty: 6 },
      { item: 'kertas', qty: 40 },
    ])
    sell(
      142,
      'bintang',
      [
        { item: 'laptop', qty: 4 },
        { item: 'webcam', qty: 6 },
      ],
      { via: 'quote' }
    )
    sell(
      136,
      'lumen',
      [
        { item: 'webcam', qty: 10, price: '79' },
        { item: 'ssd', qty: 5, price: '59' },
      ],
      { via: 'direct', payAfterDays: 30 }
    )
    sell(128, 'karya', [
      { item: 'monitor', qty: 4 },
      { item: 'keyboard', qty: 6 },
    ])
    sell(
      120,
      'maju',
      [
        { item: 'kursi', qty: 10 },
        { item: 'meja', qty: 6 },
      ],
      { via: 'quote' }
    )
    sell(
      112,
      'rejeki',
      [
        { item: 'kertas', qty: 100 },
        { item: 'tinta', qty: 8 },
      ],
      { via: 'direct', method: 'cash', payAfterDays: 0 }
    )
    sell(104, 'nusantara', [
      { item: 'laptop', qty: 6 },
      { item: 'ssd', qty: 6 },
    ])
    sell(97, 'cendekia', [
      { item: 'printer', qty: 4 },
      { item: 'kertas', qty: 60 },
      { item: 'router', qty: 3 },
    ])
    sell(88, 'bintang', [
      { item: 'monitor', qty: 6 },
      { item: 'keyboard', qty: 10 },
    ])
    sell(
      80,
      'sehat',
      [
        { item: 'laptop', qty: 2 },
        { item: 'printer', qty: 2 },
      ],
      { via: 'quote' }
    )
    sell(73, 'karya', [
      { item: 'kabel', qty: 4 },
      { item: 'router', qty: 5 },
    ])
    sell(66, 'maju', [
      { item: 'laptop', qty: 6, price: '13750000' },
      { item: 'monitor', qty: 6 },
    ])
    sell(60, 'lumen', [{ item: 'webcam', qty: 12, price: '80' }], {
      via: 'direct',
      payAfterDays: 25,
    })
    sell(52, 'rejeki', [{ item: 'kertas', qty: 90 }], {
      via: 'direct',
      method: 'cash',
      payAfterDays: 0,
    })

    // Open receivables spread over the aging buckets.
    sell(
      125,
      'karya',
      [
        { item: 'meja', qty: 3 },
        { item: 'kursi', qty: 3 },
      ],
      { pay: 'none' }
    ) // 90+ overdue
    sell(
      95,
      'sehat',
      [
        { item: 'tinta', qty: 10 },
        { item: 'kertas', qty: 50 },
      ],
      { pay: 'partial', payAfterDays: 15 }
    ) // 61–90
    sell(
      70,
      'bintang',
      [
        { item: 'laptop', qty: 3 },
        { item: 'webcam', qty: 4 },
      ],
      { pay: 'none', via: 'quote' }
    ) // 31–60
    sell(
      48,
      'nusantara',
      [
        { item: 'monitor', qty: 5 },
        { item: 'ssd', qty: 5 },
      ],
      { pay: 'partial', payAfterDays: 10 }
    ) // 1–30
    sell(
      42,
      'cendekia',
      [
        { item: 'kursi', qty: 6 },
        { item: 'meja', qty: 4 },
      ],
      { pay: 'none' }
    ) // 1–30
    sell(
      25,
      'maju',
      [
        { item: 'laptop', qty: 4 },
        { item: 'keyboard', qty: 4 },
      ],
      { pay: 'none', via: 'quote' }
    ) // current
    sell(
      20,
      'lumen',
      [
        { item: 'webcam', qty: 8, price: '81' },
        { item: 'ssd', qty: 4, price: '60' },
      ],
      { via: 'direct', pay: 'none', dueDays: 45 }
    )
    sell(
      14,
      'karya',
      [
        { item: 'printer', qty: 2 },
        { item: 'tinta', qty: 4 },
      ],
      { pay: 'partial', payAfterDays: 5 }
    )
    sell(
      7,
      'sehat',
      [
        { item: 'router', qty: 2 },
        { item: 'kabel', qty: 1 },
      ],
      { pay: 'none' }
    )
    sell(
      3,
      'rejeki',
      [
        { item: 'kertas', qty: 60 },
        { item: 'tinta', qty: 4 },
      ],
      { via: 'direct', method: 'cash', payAfterDays: 0 }
    )

    // A voided invoice (customer cancelled before paying).
    at(realNow, 33, () => {
      const inv = createInvoice({
        customerId: customer.nusantara,
        currencyCode: 'IDR',
        lines: [
          { itemId: item.router, qty: '4', unitPrice: itemInfo('router').price, taxRate: PPN },
        ],
        createdByUserId: actor,
      })
      postInvoice({ invoiceId: inv.id, postedByUserId: actor })
      voidInvoice({ invoiceId: inv.id, voidedByUserId: actor })
      bump('invoices')
    })

    // A draft invoice waiting to be posted.
    at(realNow, 1, () => {
      createInvoice({
        customerId: customer.bintang,
        currencyCode: 'IDR',
        lines: [
          { itemId: item.monitor, qty: '3', unitPrice: itemInfo('monitor').price, taxRate: PPN },
        ],
        createdByUserId: actor,
      })
      bump('invoices')
    })

    // Pipeline: quotes and sales orders in every state.
    const quote = (
      daysAgo: number,
      cust: CustomerKey,
      lines: SellLine[],
      status: 'draft' | 'sent' | 'accepted' | 'rejected'
    ): void => {
      const currency = CUSTOMERS.find((c) => c.key === cust)?.currency ?? 'IDR'
      const q = at(realNow, daysAgo, () =>
        createQuote({
          customerId: customer[cust],
          currencyCode: currency,
          lines: lineInputs(lines, currency),
          createdByUserId: actor,
        })
      )
      bump('quotes')
      const path = {
        draft: [],
        sent: ['sent'],
        accepted: ['sent', 'accepted'],
        rejected: ['sent', 'rejected'],
      } as const
      for (const s of path[status]) at(realNow, daysAgo, () => updateQuoteStatus(q.id, s))
    }
    quote(
      12,
      'nusantara',
      [
        { item: 'laptop', qty: 10 },
        { item: 'monitor', qty: 10 },
      ],
      'sent'
    )
    quote(
      8,
      'cendekia',
      [
        { item: 'printer', qty: 5 },
        { item: 'kertas', qty: 100 },
      ],
      'accepted'
    )
    quote(5, 'sehat', [{ item: 'kursi', qty: 6 }], 'draft')
    quote(30, 'karya', [{ item: 'ssd', qty: 20 }], 'rejected')
    quote(2, 'lumen', [{ item: 'webcam', qty: 20, price: '79' }], 'sent')

    const order = (
      daysAgo: number,
      cust: CustomerKey,
      lines: SellLine[],
      status: 'draft' | 'confirmed' | 'cancelled'
    ): void => {
      const so = at(realNow, daysAgo, () =>
        createSalesOrder({
          customerId: customer[cust],
          currencyCode: 'IDR',
          lines: lineInputs(lines, 'IDR'),
          createdByUserId: actor,
        })
      )
      bump('salesOrders')
      if (status !== 'draft') at(realNow, daysAgo, () => updateSalesOrderStatus(so.id, status))
    }
    order(
      6,
      'maju',
      [
        { item: 'meja', qty: 5 },
        { item: 'kursi', qty: 5 },
      ],
      'confirmed'
    )
    order(4, 'bintang', [{ item: 'router', qty: 4 }], 'draft')
    order(22, 'rejeki', [{ item: 'kertas', qty: 200 }], 'cancelled')

    // Monthly overheads: salaries + rent/utilities from the bank.
    for (let m = 5; m >= 0; m--) {
      const daysAgo = m * 30 + 2
      postJournalEntry({
        tsUtc: epochDaysAgo(realNow, daysAgo),
        memo: 'Pembayaran gaji karyawan',
        lines: [
          { accountId: acc('5200'), debit: '9500000', credit: '0', currencyCode: 'IDR' },
          { accountId: acc('1110'), debit: '0', credit: '9500000', currencyCode: 'IDR' },
        ],
        postedByUserId: actor,
      })
      postJournalEntry({
        tsUtc: epochDaysAgo(realNow, daysAgo + 1),
        memo: 'Sewa ruko, listrik & internet',
        lines: [
          { accountId: acc('5900'), debit: '4250000', credit: '0', currencyCode: 'IDR' },
          { accountId: acc('1110'), debit: '0', credit: '4250000', currencyCode: 'IDR' },
        ],
        postedByUserId: actor,
      })
      counts.journals = (counts.journals ?? 0) + 2
    }

    seedV2Extras(db, actor, realNow, counts)
    seedV3Extras(db, realNow, counts)
    writeMarker(db, actor, realNow)
  })()

  return { seeded: true, counts }
}

function writeMarker(db: Database.Database, actor: string | null, realNow: number): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at, updated_by_user_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(MARKER_KEY, DEMO_SEED_VERSION, Math.floor(realNow / 1000), actor)
}

function idBy(db: Database.Database, sql: string, key: string): string | null {
  const row = db.prepare(sql).get(key) as { id: string } | undefined
  return row?.id ?? null
}

/**
 * Version-2 demo features: company profile, payment terms / selling prices
 * on existing masters, a second warehouse with a transfer, a stock opname,
 * a credit note (customer return), a debit note (purchase return) and a
 * monthly recurring invoice. Idempotent per database via the marker.
 */
function seedV2Extras(
  db: Database.Database,
  _actor: string | null,
  realNow: number,
  counts: Record<string, number>
): void {
  const bump = (k: string): void => {
    counts[k] = (counts[k] ?? 0) + 1
  }

  updateCompanyProfile({
    name: 'PT CodeWorks Demo Nusantara',
    address: 'Jl. Gatot Subroto Kav. 52, Kuningan, Jakarta Selatan 12950',
    phone: '021-5290-1234',
    email: 'halo@codeworks-demo.co.id',
    npwp: '09.876.543.2-012.000',
  })

  // Masters: terms, selling prices, thresholds (fills v1 databases too).
  for (const sup of SUPPLIERS) {
    const id = idBy(db, 'SELECT id FROM suppliers WHERE name = ? AND deleted_at IS NULL', sup.name)
    if (id) updateSupplier(id, { paymentTermsDays: PAYMENT_TERMS[sup.key] ?? null })
  }
  for (const cust of CUSTOMERS) {
    const id = idBy(db, 'SELECT id FROM customers WHERE name = ? AND deleted_at IS NULL', cust.name)
    if (id) updateCustomer(id, { paymentTermsDays: PAYMENT_TERMS[cust.key] ?? null })
  }
  const item = {} as Record<ItemKey, string>
  for (const it of ITEMS) {
    const id = idBy(db, 'SELECT id FROM items WHERE sku = ? AND deleted_at IS NULL', it.sku)
    if (!id) continue
    item[it.key] = id
    updateItem(id, { sellPrice: it.price, minQty: MIN_QTY[it.key] ?? null })
  }
  const customerId = (key: CustomerKey): string | null => {
    const c = CUSTOMERS.find((x) => x.key === key)
    return c ? idBy(db, 'SELECT id FROM customers WHERE name = ?', c.name) : null
  }
  const supplierId = (key: SupplierKey): string | null => {
    const sp = SUPPLIERS.find((x) => x.key === key)
    return sp ? idBy(db, 'SELECT id FROM suppliers WHERE name = ?', sp.name) : null
  }

  // Each extra checks for itself first, so a partial earlier run (or a
  // re-run) never duplicates data.
  const has = (sql: string): boolean => ((db.prepare(sql).get() as { n: number }).n ?? 0) > 0

  // Second warehouse + a transfer into it.
  const main = ensureDefaultWarehouse()
  const existingSby = idBy(db, 'SELECT id FROM warehouses WHERE code = ?', 'SBY')
  const surabaya = existingSby
    ? { id: existingSby }
    : at(realNow, 40, () => createWarehouse({ code: 'SBY', name: 'Gudang Surabaya' }))
  if (!existingSby) bump('warehouses')
  if (item.kertas && item.tinta && !has('SELECT COUNT(*) n FROM stock_transfers')) {
    at(realNow, 38, () => {
      const trf = createTransfer({
        fromWarehouseId: main.id,
        toWarehouseId: surabaya.id,
        note: 'Stok cabang Surabaya',
        lines: [
          { itemId: item.kertas, qty: '60' },
          { itemId: item.tinta, qty: '6' },
        ],
      })
      postTransfer({ id: trf.id })
    })
    bump('transfers')
  }

  // Monthly stock opname: a few small differences.
  if (item.kertas && item.keyboard && !has('SELECT COUNT(*) n FROM stock_adjustments')) {
    at(realNow, 15, () => {
      const qtyOf = (id: string): number => {
        const row = db
          .prepare('SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
          .get(id, main.id) as { qty: string } | undefined
        return Math.round(Number(row?.qty ?? '0'))
      }
      const adj = createAdjustment({
        warehouseId: main.id,
        kind: 'opname',
        reason: 'Stok opname bulanan: selisih hitung fisik',
        lines: [
          { itemId: item.kertas, countedQty: String(Math.max(0, qtyOf(item.kertas) - 5)) },
          { itemId: item.keyboard, countedQty: String(Math.max(0, qtyOf(item.keyboard) - 1)) },
        ],
      })
      postAdjustment({ id: adj.id })
    })
    bump('adjustments')
  }

  // Customer return: 1 keyboard set back from Maju's open (unpaid) invoice,
  // which reduces what they still owe.
  const maju = customerId('maju')
  const majuInvoice =
    maju && item.keyboard
      ? (db
          .prepare(
            `SELECT si.id FROM sales_invoices si
             JOIN sales_invoice_lines l ON l.sales_invoice_id = si.id
             WHERE si.customer_id = ? AND si.status = 'posted' AND l.item_id = ?
             ORDER BY si.posted_at_utc DESC LIMIT 1`
          )
          .get(maju, item.keyboard) as { id: string } | undefined)
      : undefined
  if (majuInvoice && item.keyboard && !has('SELECT COUNT(*) n FROM sales_credit_notes')) {
    at(realNow, 12, () => {
      const cn = createCreditNote({
        invoiceId: majuInvoice.id,
        reason: 'Keyboard tidak berfungsi, retur',
        lines: [{ itemId: item.keyboard, qty: '1', restock: true }],
      })
      postCreditNote(cn.id)
    })
    bump('creditNotes')
  }

  // Purchase return: 2 chairs back to the furniture supplier.
  const furnitur = supplierId('furnitur')
  const chairBill =
    furnitur && item.kursi
      ? (db
          .prepare(
            `SELECT vb.id FROM vendor_bills vb
             JOIN vendor_bill_lines l ON l.vendor_bill_id = vb.id
             WHERE vb.supplier_id = ? AND vb.status IN ('posted','paid') AND l.item_id = ?
             ORDER BY vb.posted_at_utc DESC LIMIT 1`
          )
          .get(furnitur, item.kursi) as { id: string } | undefined)
      : undefined
  if (chairBill && item.kursi && !has('SELECT COUNT(*) n FROM purchase_debit_notes')) {
    at(realNow, 10, () => {
      const dn = createDebitNote({
        billId: chairBill.id,
        reason: 'Kursi rusak saat pengiriman',
        lines: [{ itemId: item.kursi, qty: '2', restock: true }],
      })
      postDebitNote(dn.id)
    })
    bump('debitNotes')
  }

  // Monthly recurring invoice: printer & paper supply contract.
  const cendekia = customerId('cendekia')
  if (cendekia && item.kertas && item.tinta && !has('SELECT COUNT(*) n FROM recurring_invoices')) {
    const next = new Date(realNow + 5 * DAY_MS)
    createRecurring({
      customerId: cendekia,
      currencyCode: 'IDR',
      interval: 'monthly',
      nextRunDate: `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`,
      lines: [
        { itemId: item.kertas, qty: '40', unitPrice: '52000', taxRate: PPN },
        { itemId: item.tinta, qty: '4', unitPrice: '420000', taxRate: PPN },
      ],
    })
    bump('recurringTemplates')
  }
}

/**
 * Version-3 demo features (remaining-work plan): a DRAFT warehouse transfer
 * (editable / deletable), a back-dated draft purchase order (document date
 * ≠ creation date) and a soft-deleted quote waiting in the recycle bin.
 * Each block checks for itself first.
 */
function seedV3Extras(
  db: Database.Database,
  realNow: number,
  counts: Record<string, number>
): void {
  const bump = (k: string): void => {
    counts[k] = (counts[k] ?? 0) + 1
  }
  const has = (sql: string): boolean => ((db.prepare(sql).get() as { n: number }).n ?? 0) > 0
  const itemId = (sku: string): string | null =>
    idBy(db, 'SELECT id FROM items WHERE sku = ? AND deleted_at IS NULL', sku)

  // Draft transfer back from Surabaya (not posted, so it can be edited).
  const main = ensureDefaultWarehouse()
  const sby = idBy(db, 'SELECT id FROM warehouses WHERE code = ?', 'SBY')
  const paper = itemId('PPR-A4-70')
  if (sby && paper && !has("SELECT COUNT(*) n FROM stock_transfers WHERE status = 'draft'")) {
    at(realNow, 2, () =>
      createTransfer({
        fromWarehouseId: sby,
        toWarehouseId: main.id,
        note: 'Rencana tarik kembali kertas dari Surabaya',
        lines: [{ itemId: paper, qty: '20' }],
      })
    )
    bump('draftTransfers')
  }

  // Back-dated draft PO: entered today for an order agreed 10 days ago.
  const supplier = idBy(db, 'SELECT id FROM suppliers WHERE name = ?', 'PT Global Tekno Distribusi')
  const ssd = itemId('SSD-SS-512')
  if (
    supplier &&
    ssd &&
    !has(
      "SELECT COUNT(*) n FROM purchase_orders WHERE status = 'draft' AND issued_at_utc < created_at - 86400"
    )
  ) {
    createPurchaseOrder({
      supplierId: supplier,
      currencyCode: 'IDR',
      issuedAtUtc: Math.floor((realNow - 10 * DAY_MS) / 1000),
      lines: [
        {
          itemId: ssd,
          description: 'SSD Samsung 980 NVMe 512GB',
          qty: '15',
          unitPrice: '700000',
          taxRate: PPN,
        },
      ],
      createdByUserId: null,
    })
    bump('backdatedPurchaseOrders')
  }

  // A quote created by mistake and deleted — restorable from Item Terhapus.
  const customer = idBy(db, 'SELECT id FROM customers WHERE name = ?', 'Toko Sumber Rejeki')
  const ink = itemId('INK-EP-003')
  if (customer && ink && !has('SELECT COUNT(*) n FROM sales_quotes WHERE deleted_at IS NOT NULL')) {
    const quote = at(realNow, 4, () =>
      createQuote({
        customerId: customer,
        currencyCode: 'IDR',
        lines: [
          {
            itemId: ink,
            description: 'Tinta Epson 003 (4 warna)',
            qty: '12',
            unitPrice: '420000',
            taxRate: PPN,
          },
        ],
        createdByUserId: null,
      })
    )
    at(realNow, 3, () => deleteQuote({ id: quote.id }))
    bump('deletedQuotes')
  }
}
