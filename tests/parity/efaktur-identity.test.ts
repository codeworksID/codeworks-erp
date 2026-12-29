/**
 * Parity — who an e-Faktur (Coretax XML) is written for: the buyer's NIK,
 * passport and NPWP, and which invoices carry a warning.
 *
 * Ported from tests/efaktur-coretax.test.ts, which tests the TypeScript
 * service directly. Every other skip reason is in reports-corners.test.ts.
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { startWithHost } from './host-kit'
import { customer, type DocLine, item, local, salesInvoice } from './reports-kit'

interface Issue {
  readonly invoiceId: string
  readonly reason: string
  readonly detail?: string
}

describe.each(BACKENDS)('e-Faktur buyer identity ($name backend)', (backend) => {
  beforeEach(async () => {
    await startWithHost(backend, 'efaktur-identity')
    await backend.setNow(T0)
    await signInBoth(backend)
    const res = await call('company:update', {
      name: 'PT Kita Sendiri',
      address: 'Jl. Kita 1',
      phone: '',
      email: '',
      npwp: '0123456789012345',
      nitku: '',
    })
    expect(res.ok).toBe(true)
    await item(backend, { id: 'i1', sku: 'SKU-A', name: 'Barang A' })
    await item(backend, { id: 'rim', sku: 'SKU-R', name: 'Kertas', uom: 'rim' })
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown): Promise<Envelope> {
    return backend.invoke(channel, payload, ADMIN_WINDOW)
  }

  let minute = 0

  /** A posted invoice of 10 January 2027, one minute after the previous one. */
  async function invoice(id: string, party: string, lines: DocLine[]): Promise<void> {
    minute += 1
    await salesInvoice(backend, {
      id,
      party,
      number: id.toUpperCase(),
      status: 'posted',
      subtotal: '1',
      tax: '0',
      total: '1',
      createdAt: local(2027, 1, 10, 9, minute % 60),
      lines,
    })
  }

  const ONE: DocLine = { item: 'i1', qty: '1', price: '1000', taxRate: '11' }

  async function exportXml(): Promise<{ xml: string; skipped: Issue[]; warnings: Issue[] }> {
    const res = await call('reports:exportEfaktur', {
      from: local(2027, 1, 1, 0),
      to: local(2027, 1, 31, 23, 59, 59),
    })
    expect(res.ok, JSON.stringify(res)).toBe(true)
    const path = (res.paths as string[])[0] as string
    return {
      xml: readFileSync(path, 'utf8'),
      skipped: res.skipped as Issue[],
      warnings: res.warnings as Issue[],
    }
  }

  /** The tags of the faktur whose RefDesc is `ref`. */
  function fields(xml: string, ref: string): Record<string, string> {
    const faktur = xml
      .split('<TaxInvoice>')
      .find((part) => part.includes(`<RefDesc>${ref}</RefDesc>`))
    expect(faktur, ref).toBeDefined()
    return Object.fromEntries(
      [...(faktur ?? '').matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map((m) => [m[1], m[2]])
    )
  }

  it('accepts a NIK by its province, birth date and serial number', async () => {
    const cases: Array<[id: string, nik: string, plausible: boolean]> = [
      ['man', '3171011508850001', true],
      ['woman', '3171015508850001', true], // women: day + 40
      ['province', '0971011508850001', false],
      ['day', '3171013208850001', false], // day 32
      ['month', '3171011513850001', false], // month 13
      ['serial', '3171011508850000', false],
      ['zeros', '0000000000000000', false],
    ]
    for (const [id, taxId] of cases) {
      await customer(backend, { id, code: id, name: id, taxId, taxIdType: 'nik' })
      await invoice(id, id, [ONE])
    }
    const { xml, skipped } = await exportXml()
    expect(skipped).toEqual(
      cases
        .filter(([, , plausible]) => !plausible)
        .map(([id, nik]) => ({
          invoiceId: id,
          documentNumber: id.toUpperCase(),
          reason: 'invalid_buyer_nik',
          detail: nik,
        }))
    )
    expect(xml.match(/<TaxInvoice>/g)).toHaveLength(2)
  })

  it('writes a NIK as National ID in Indonesia and a passport with its country', async () => {
    await customer(backend, {
      id: 'budi',
      code: 'C-N',
      name: 'Budi Santoso',
      taxId: '3171011508850001',
      taxIdType: 'nik',
      taxCountry: 'SGP', // a NIK holder is always in Indonesia
    })
    await customer(backend, {
      id: 'john',
      code: 'C-P',
      name: 'John Doe',
      taxId: 'A1234567',
      taxIdType: 'passport',
      taxCountry: 'SGP',
    })
    await invoice('i-nik', 'budi', [ONE])
    await invoice('i-pass', 'john', [ONE])
    const { xml, skipped } = await exportXml()
    expect(skipped).toEqual([])
    expect(fields(xml, 'I-NIK')).toMatchObject({
      BuyerTin: '0000000000000000',
      BuyerDocument: 'National ID',
      BuyerDocumentNumber: '3171011508850001',
      BuyerCountry: 'IDN',
      BuyerIDTKU: '000000',
    })
    expect(fields(xml, 'I-PASS')).toMatchObject({
      BuyerTin: '0000000000000000',
      BuyerDocument: 'Passport',
      BuyerDocumentNumber: 'A1234567',
      BuyerCountry: 'SGP',
      BuyerIDTKU: '000000',
    })
  })

  it('warns only about exported invoices, and once per converted NPWP', async () => {
    await customer(backend, {
      id: 'lama',
      code: 'C-L',
      name: 'PT Lama',
      taxId: '02.111.222.3-444.000',
    })
    const rim = (qty: string): DocLine => ({ item: 'rim', qty, price: '1000', taxRate: '11' })
    await invoice('skipped', 'lama', [rim('1'), rim('0.125')])
    await invoice('first', 'lama', [rim('2')])
    await invoice('second', 'lama', [rim('3')])
    const { xml, skipped, warnings } = await exportXml()
    expect(skipped.map((s) => [s.invoiceId, s.reason])).toEqual([['skipped', 'qty_precision']])
    expect(warnings.map((w) => [w.invoiceId, w.reason, w.detail])).toEqual([
      ['first', 'unit_fallback', 'Kertas (rim)'],
      ['first', 'npwp_converted', 'PT Lama: 0021112223444000'],
    ])
    // The unknown unit is sent as "Lainnya".
    expect(fields(xml, 'FIRST').Unit).toBe('UM.0033')
  })

  it('takes the tax base from the stored 4-decimal price', async () => {
    await customer(backend, { id: 'pt', code: 'C-1', name: 'PT Satu', taxId: '0021112223444000' })
    await invoice('dpp', 'pt', [{ item: 'i1', qty: '1000', price: '15315.3153', taxRate: '11' }])
    const { xml } = await exportXml()
    expect(fields(xml, 'DPP')).toMatchObject({
      Price: '15315.32',
      Qty: '1000',
      TaxBase: '15315315.30',
    })
  })

  it('stores the buyer identity in the form Coretax takes', async () => {
    const saved = await call('masters:saveCustomer', {
      name: 'PT Satu',
      taxId: '0021112223444000',
      nitku: '0021.1122.2344.4000.000.001',
      ppnCollector: 'government',
      taxCountry: 'idn',
    })
    expect(saved.customer).toMatchObject({
      nitku: '0021112223444000000001',
      taxCountry: 'IDN',
      ppnCollector: 'government',
    })
    // The tax office lists Myanmar by its 2-letter code.
    const myanmar = await call('masters:saveCustomer', { name: 'Myanmar Co', taxCountry: 'mmr' })
    expect(myanmar.customer).toMatchObject({ taxCountry: 'MM' })
    for (const [bad, code] of [
      [{ nitku: '123' }, 'MASTERS_INVALID_INPUT'],
      [{ taxCountry: 'INDO' }, 'IPC_VALIDATION_FAILED'],
    ] as const) {
      const res = await call('masters:saveCustomer', { name: 'X', ...bad })
      expect(res).toMatchObject({ ok: false, code })
    }
  })
})
