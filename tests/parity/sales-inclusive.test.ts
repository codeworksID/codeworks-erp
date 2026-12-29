/**
 * Parity — "prices include tax" on sales documents, and the totals a form
 * shows against the totals the core saves.
 *
 * Runs against the Rust core. The form side is the real renderer helper
 * (`documentAmounts`), so a change to either rounding breaks this file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AmountOptions,
  createEmptyLine,
  linesTotals,
} from '../../src/renderer/components/documents/lineItems'
import { signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { CUST_A, ITEM_A, ITEM_SVC, seedSales } from './sales-kit'
import { applyRegion, GB_REGION, saveTaxCode, taxCodeInput } from './taxes-kit'

interface Doc {
  id: string
  subtotal: string
  taxAmount: string
  total: string
  pricesIncludeTax?: boolean
}

const LINES = [{ itemId: ITEM_SVC, qty: '10', unitPrice: '16650', taxRate: '11' }]
const INSIDE = ['150000.0000', '16500.0000', '166500.0000']
const ON_TOP = ['166500.0000', '18315.0000', '184815.0000']
const totals = (d: Doc) => [d.subtotal, d.taxAmount, d.total]

describe.each(BACKENDS)('sales with tax in the price ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedSales(backend)
  })
  afterEach(async () => {
    await backend.stop()
  })

  async function ok(channel: string, payload: unknown): Promise<Envelope> {
    const res = await backend.invoke(channel, payload, 1)
    if (res.ok !== true) throw new Error(`${channel}: ${JSON.stringify(res)}`)
    return res
  }
  const head = { customerId: CUST_A, currencyCode: 'IDR' }

  it('quotes and orders keep the flag; false counts, with or without lines', async () => {
    for (const [create, update, key] of [
      ['sales:createQuote', 'sales:updateQuote', 'quote'],
      ['sales:createOrder', 'sales:updateOrder', 'order'],
    ] as const) {
      const lines = [{ ...LINES[0], description: 'Jasa' }]
      const made = (await ok(create, { ...head, pricesIncludeTax: true, lines }))[key] as Doc
      expect(totals(made)).toEqual(INSIDE)
      const kept = (await ok(update, { id: made.id, lines }))[key] as Doc
      expect(totals(kept)).toEqual(INSIDE)
      const off = (await ok(update, { id: made.id, pricesIncludeTax: false }))[key] as Doc
      expect(totals(off)).toEqual(ON_TOP)
      expect(off.pricesIncludeTax).toBeUndefined()
      const on = (await ok(update, { id: made.id, pricesIncludeTax: true, lines }))[key] as Doc
      expect(totals(on)).toEqual(INSIDE)
    }
  })

  it('unticking a draft invoice counts', async () => {
    const made = (
      await ok('sales:createInvoice', { ...head, pricesIncludeTax: true, lines: LINES })
    ).invoice as Doc
    expect(totals(made)).toEqual(INSIDE)
    const off = (
      await ok('sales:updateInvoice', { invoiceId: made.id, pricesIncludeTax: false, lines: LINES })
    ).invoice as Doc
    expect(totals(off)).toEqual(ON_TOP)
    expect(off.pricesIncludeTax).toBeUndefined()
  })

  it('a credit note reads the invoice prices like the invoice did', async () => {
    const invoice = (
      await ok('sales:createInvoice', { ...head, pricesIncludeTax: true, lines: LINES })
    ).invoice as Doc
    await ok('sales:postInvoice', { invoiceId: invoice.id })
    for (const flag of [{}, { pricesIncludeTax: false }]) {
      const note = (
        await ok('sales:createCreditNote', {
          invoiceId: invoice.id,
          ...flag,
          lines: [{ itemId: ITEM_SVC, qty: '5' }],
        })
      ).creditNote as Doc
      expect(totals(note)).toEqual(['75000.0000', '8250.0000', '83250.0000'])
      expect(note.pricesIncludeTax).toBe(true)
    }
  })

  it('order → delivery note → invoice keeps the flag and the tax code', async () => {
    const code = await saveTaxCode(
      backend,
      taxCodeInput({ code: 'OUT11', name: 'Keluaran 11', rate: '11', kind: 'sales' })
    )
    const order = (
      await ok('sales:createOrder', {
        ...head,
        pricesIncludeTax: true,
        lines: [
          {
            itemId: ITEM_A,
            description: 'A',
            qty: '1',
            unitPrice: '16650',
            taxRate: '11',
            taxCodeId: code.id,
          },
        ],
      })
    ).order as Doc
    await ok('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
    const open = (await ok('delivery:openLines', { salesOrderId: order.id })).lines as Array<{
      orderLineId: string
      itemId: string
    }>
    const delivery = (
      await ok('delivery:create', {
        customerId: CUST_A,
        salesOrderId: order.id,
        issuedAtUtc: T0,
        lines: open.map((l) => ({ orderLineId: l.orderLineId, itemId: l.itemId, qty: '1' })),
      })
    ).delivery as { id: string }
    await ok('delivery:ship', { id: delivery.id })
    const { invoiceId } = await ok('delivery:invoice', { id: delivery.id })
    const got = await ok('sales:getInvoice', { id: invoiceId })
    expect(totals(got.invoice as Doc)).toEqual(['15000.0000', '1650.0000', '16650.0000'])
    expect((got.invoice as Doc).pricesIncludeTax).toBe(true)
    expect(got.lines).toEqual([expect.objectContaining({ taxCodeId: code.id, taxRate: '11' })])
  })

  it('a recurring template hands its flag and tax code to every invoice', async () => {
    const code = await saveTaxCode(
      backend,
      taxCodeInput({ code: 'OUT11', name: 'Keluaran 11', rate: '11', kind: 'sales' })
    )
    const made = (
      await ok('recurring:create', {
        ...head,
        pricesIncludeTax: true,
        lines: [{ ...LINES[0], taxCodeId: code.id }],
        interval: 'monthly',
        nextRunDate: '2027-01-01',
      })
    ).template as { id: string; pricesIncludeTax?: boolean }
    expect(made.pricesIncludeTax).toBe(true)
    // Pausing and resuming says nothing about the flag.
    const same = (await ok('recurring:update', { id: made.id, isActive: true })).template
    expect(same).toMatchObject({ pricesIncludeTax: true })
    const run = async (today: string) => {
      const res = await ok('recurring:runDue', { today })
      const [created] = res.created as Array<{ invoiceId: string }>
      return ok('sales:getInvoice', { id: created?.invoiceId })
    }
    const first = await run('2027-01-01')
    expect(totals(first.invoice as Doc)).toEqual(INSIDE)
    expect(first.lines).toEqual([expect.objectContaining({ taxCodeId: code.id })])

    await ok('recurring:update', { id: made.id, pricesIncludeTax: false })
    const second = await run('2027-02-01')
    expect(totals(second.invoice as Doc)).toEqual(ON_TOP)
  })

  // ── an order invoiced through its delivery notes ─────────────────────────

  interface Order extends Doc {
    status: string
    progress?: string
  }
  const readOrder = async (id: string) => ok('sales:getOrder', { id })
  const state = async (id: string) => {
    const order = (await readOrder(id)).order as Order
    return [order.status, order.progress]
  }

  async function confirmedOrder(): Promise<Order> {
    const order = (
      await ok('sales:createOrder', {
        ...head,
        lines: [
          { itemId: ITEM_A, description: 'A', qty: '4', unitPrice: '1000', taxRate: '0' },
          { itemId: ITEM_SVC, description: 'Jasa', qty: '1', unitPrice: '500', taxRate: '0' },
        ],
      })
    ).order as Order
    await ok('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
    return order
  }

  async function ship(orderId: string, qty: string): Promise<string> {
    const open = (await ok('delivery:openLines', { salesOrderId: orderId })).lines as Array<{
      orderLineId: string
      itemId: string
    }>
    const { delivery } = await ok('delivery:create', {
      customerId: CUST_A,
      salesOrderId: orderId,
      issuedAtUtc: T0,
      lines: open.map((l) => ({ orderLineId: l.orderLineId, itemId: l.itemId, qty })),
    })
    const { id } = delivery as { id: string }
    await ok('delivery:ship', { id })
    return id
  }

  async function invoiceNote(id: string) {
    const { invoiceId } = await ok('delivery:invoice', { id })
    const got = await ok('sales:getInvoice', { id: invoiceId })
    return {
      invoice: got.invoice as Doc & { salesOrderId: string; deliveryOrderId?: string },
      items: (got.lines as Array<{ itemId: string; qty: string }>).map((l) => [l.itemId, l.qty]),
    }
  }

  it('is partly delivered, delivered, partly invoiced and then invoiced', async () => {
    const order = await confirmedOrder()
    expect(await state(order.id)).toEqual(['confirmed', undefined])
    const one = await ship(order.id, '1')
    expect(await state(order.id)).toEqual(['confirmed', 'partly_delivered'])
    const rest = await ship(order.id, '3')
    expect(await state(order.id)).toEqual(['confirmed', 'delivered'])

    const first = await invoiceNote(one)
    expect(first.invoice).toMatchObject({ salesOrderId: order.id, deliveryOrderId: one })
    // The service comes along once, on the first invoice.
    expect(first.items).toEqual([
      [ITEM_A, '1.0000'],
      [ITEM_SVC, '1.0000'],
    ])
    expect(await state(order.id)).toEqual(['confirmed', 'partly_invoiced'])
    const listed = (await ok('sales:listOrders', {})).orders as Order[]
    expect(listed.find((o) => o.id === order.id)?.progress).toBe('partly_invoiced')

    const second = await invoiceNote(rest)
    expect(second.items).toEqual([[ITEM_A, '3.0000']])
    expect(Number(first.invoice.total) + Number(second.invoice.total)).toBe(Number(order.total))
    expect(await state(order.id)).toEqual(['invoiced', undefined])

    // Deleting or voiding one invoice opens the order again.
    await ok('sales:deleteInvoice', { invoiceId: second.invoice.id })
    expect(await state(order.id)).toEqual(['confirmed', 'partly_invoiced'])
    const again = await invoiceNote(rest)
    await ok('sales:postInvoice', { invoiceId: again.invoice.id })
    expect(await state(order.id)).toEqual(['invoiced', undefined])
    await ok('sales:voidInvoice', { invoiceId: again.invoice.id })
    expect(await state(order.id)).toEqual(['confirmed', 'partly_invoiced'])
  })

  it('a service taken off the draft can be invoiced straight from the order', async () => {
    const order = await confirmedOrder()
    const { invoice } = await invoiceNote(await ship(order.id, '4'))
    expect(await state(order.id)).toEqual(['invoiced', undefined])
    const goods = { itemId: ITEM_A, qty: '4', unitPrice: '1000', taxRate: '0' }
    // The link to the order is the delivery note's, whatever is sent.
    const kept = await ok('sales:updateInvoice', {
      invoiceId: invoice.id,
      salesOrderId: null,
      lines: [goods],
    })
    expect(kept.invoice).toMatchObject({ salesOrderId: order.id })
    expect(await state(order.id)).toEqual(['confirmed', 'services_left'])
    expect((await readOrder(order.id)).openServiceLines).toEqual([
      expect.objectContaining({ itemId: ITEM_SVC, qty: '1.0000' }),
    ])

    const direct = { ...head, salesOrderId: order.id }
    const refused = await backend.invoke('sales:createInvoice', { ...direct, lines: [goods] }, 1)
    expect(refused).toMatchObject({
      ok: false,
      message: 'sales_order_has_deliveries: invoice the order through its surat jalan',
    })
    await ok('sales:createInvoice', {
      ...direct,
      lines: [{ itemId: ITEM_SVC, qty: '1', unitPrice: '500', taxRate: '0' }],
    })
    expect(await state(order.id)).toEqual(['invoiced', undefined])
  })

  it('an order with delivery notes cannot be edited, so its lines cannot come loose', async () => {
    const order = await confirmedOrder()
    await ship(order.id, '1')
    const res = await backend.invoke('sales:updateOrder', { id: order.id, lines: [] }, 1)
    expect(res).toMatchObject({ ok: false, code: 'SALES_NOT_DRAFT' })
  })

  // ── the form against the core ────────────────────────────────────────────

  type Row = [qty: string, price: string, rate: string, code?: 'x' | 'y']
  const TABLE: Array<[name: string, rows: Row[]]> = [
    ['one line', [['10', '16650', '11']]],
    [
      'decimals in quantity and price',
      [
        ['2.5', '19999.99', '11'],
        ['0.333', '7.77', '11'],
      ],
    ],
    [
      'several lines of one rate',
      [
        ['1', '0.05', '10'],
        ['1', '0.05', '10'],
        ['3', '33.33', '10'],
      ],
    ],
    [
      'several rates',
      [
        ['7', '9999', '11'],
        ['3', '12345', '5'],
        ['1', '1000.5', '0'],
      ],
    ],
    [
      'the same rate with and without codes',
      [
        ['1', '0.05', '10', 'x'],
        ['1', '0.05', '10', 'y'],
        ['1', '0.05', '10'],
      ],
    ],
    [
      'odd rates',
      [
        ['3', '100', '8.875'],
        ['1', '99.95', '7.7'],
        ['1', '1', '100'],
      ],
    ],
    [
      'large amounts',
      [
        ['1000', '99999999.99', '11'],
        ['1', '123456789012.34', '12'],
      ],
    ],
    [
      'a free line',
      [
        ['1', '0', '11'],
        ['2', '50', '11'],
      ],
    ],
  ]

  async function compare(currency: string, base: AmountOptions): Promise<void> {
    const codes: Record<string, string> = {}
    for (const code of ['x', 'y']) {
      codes[code] = (
        await saveTaxCode(
          backend,
          taxCodeInput({ code: `T${code.toUpperCase()}`, name: code, rate: '10', kind: 'sales' })
        )
      ).id
    }
    for (const [name, rows] of TABLE) {
      for (const pricesIncludeTax of [false, true]) {
        const lines = rows.map(([qty, unitPrice, taxRate, code]) => ({
          itemId: ITEM_SVC,
          qty,
          unitPrice,
          taxRate,
          ...(code ? { taxCodeId: codes[code] as string } : {}),
        }))
        const saved = (
          await ok('sales:createInvoice', {
            customerId: CUST_A,
            currencyCode: currency,
            ...(currency === base.baseCurrency ? {} : { fxRateLocked: '2' }),
            pricesIncludeTax,
            lines,
          })
        ).invoice as Doc
        const shown = linesTotals(
          lines.map((l) => ({ ...createEmptyLine(), ...l, taxCodeId: l.taxCodeId ?? '' })),
          { ...base, currency, pricesIncludeTax }
        )
        expect([shown.subtotal, shown.tax, shown.total], `${currency} ${name}`).toEqual(
          totals(saved)
        )
      }
    }
  }

  it('the form shows what is saved: rupiah rounds down, other currencies half-up', async () => {
    const base: AmountOptions = { baseCurrency: 'IDR', rounding: 'down' }
    await compare('IDR', base)
  })

  it.each(['USD', 'JPY', 'KWD'])('the form shows what is saved in %s', async (currency) => {
    await ok('currencies:setActive', { code: currency, isActive: true })
    await compare(currency, { baseCurrency: 'IDR', rounding: 'down' })
  })

  it('the form shows what is saved where the company rounds half-up', async () => {
    await applyRegion(backend, GB_REGION)
    await compare('GBP', { baseCurrency: 'GBP', rounding: 'half_up' })
  })
})
