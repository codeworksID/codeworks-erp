/**
 * Parity — landedCosts:* answers fit the response schemas the renderer's
 * types come from. A draft has no posted figures yet, so `capitalized`,
 * `expensed`, `avgBefore` and `avgAfter` are null until it is posted.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validateIpcResponse } from '../../src/shared/ipc'
import { insertAccount, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { ok, PLAIN, SUP, seedStock } from './stock-kit'

describe.each(BACKENDS)('landed cost response schema ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedStock(backend)
    await insertAccount(backend, {
      id: 'acc-2190',
      code: '2190',
      name: 'Utang bea',
      type: 'liability',
    })
  })

  afterEach(async () => {
    await backend.stop()
  })

  it('accepts a draft with null figures and a posted one with amounts', async () => {
    const bill = await ok(backend, 'purchasing:createVendorBill', {
      supplierId: SUP,
      currencyCode: 'IDR',
      lines: [{ itemId: PLAIN, qty: '5', unitCost: '1000', taxRate: '0' }],
    })
    const billId = (bill.vendorBill as { id: string }).id
    await ok(backend, 'purchasing:postVendorBill', { billId })

    const draft = await ok(backend, 'landedCosts:create', {
      issuedAtUtc: T0,
      method: 'qty',
      targetType: 'vendor_bill',
      targetId: billId,
      charges: [{ description: 'Bea masuk', amount: '15000', accountCode: '2190' }],
    })
    const { id, lines } = draft.landedCost as { id: string; lines: Envelope[] }
    const figures = { capitalized: null, expensed: null, avgBefore: null, avgAfter: null }
    expect(lines[0]).toMatchObject(figures)
    expect(validateIpcResponse('landedCosts:create', draft)).toMatchObject({ ok: true })
    const listed = await ok(backend, 'landedCosts:list', {})
    expect(validateIpcResponse('landedCosts:list', listed)).toMatchObject({ ok: true })

    const posted = await ok(backend, 'landedCosts:post', { id })
    const [line] = (posted.landedCost as { lines: Envelope[] }).lines
    for (const key of Object.keys(figures)) expect(line?.[key], key).toEqual(expect.any(String))
    expect(validateIpcResponse('landedCosts:post', posted)).toMatchObject({ ok: true })
  })
})
