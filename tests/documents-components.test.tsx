/**
 * Shared document components (src/renderer/components/documents/*) used by
 * Sales and Purchasing: pure line helpers (immutability, default prices,
 * validation, payloads), LineItemsEditor, Party/ItemCombobox inline create,
 * RecordPaymentDialog, DocumentFilters, LinkedDocuments, AttachmentsPanel.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AttachmentsPanel,
  applyItemToLine,
  countByStatus,
  createEmptyLine,
  type DocumentFilterState,
  DocumentFilters,
  documentAmounts,
  EMPTY_DOCUMENT_FILTERS,
  formatBytes,
  type LineDraft,
  LineItemsEditor,
  LinkedDocuments,
  linesFromServer,
  linesTotals,
  matchesDocumentFilters,
  PartyCombobox,
  RecordPaymentDialog,
  removeLine,
  toDocumentLinePayload,
  toInvoiceLinePayload,
  updateLine,
  validateLines,
} from '../src/renderer/components/documents'
import { CUSTOMERS, ITEMS, installApi, Providers } from './sales-fixtures'

afterEach(() => vi.restoreAllMocks())

const MSG = {
  itemRequired: 'item!',
  qtyPositive: 'qty!',
  priceInvalid: 'price!',
  taxInvalid: 'tax!',
}

describe('lineItems helpers', () => {
  it('createEmptyLine returns a fresh object with 11% PPN every call', () => {
    const a = createEmptyLine()
    const b = createEmptyLine()
    expect(a).not.toBe(b)
    expect(a.key).not.toBe(b.key)
    expect(a).toMatchObject({ itemId: '', qty: '1', unitPrice: '', taxRate: '11' })
  })

  it('updateLine / removeLine never mutate their input', () => {
    const lines = Object.freeze([
      Object.freeze(createEmptyLine()),
      Object.freeze(createEmptyLine()),
    ])
    const key = lines[0]?.key ?? ''
    const next = updateLine(lines, key, { qty: '5' })
    expect(next).not.toBe(lines)
    expect(next[0]?.qty).toBe('5')
    expect(lines[0]?.qty).toBe('1')
    const removed = removeLine(lines, key)
    expect(removed).toHaveLength(1)
    // Removing the last line leaves one fresh blank line.
    const single = removeLine([lines[1] as LineDraft], lines[1]?.key ?? '')
    expect(single).toHaveLength(1)
    expect(single[0]?.key).not.toBe(lines[1]?.key)
  })

  it('applyItemToLine uses sellPrice for sales and defaultCost for purchases', () => {
    const line = createEmptyLine()
    expect(applyItemToLine(line, ITEMS[0], 'sales')).toMatchObject({
      itemId: 'item-1',
      description: 'Widget',
      unitPrice: '100000',
    })
    expect(applyItemToLine(line, ITEMS[0], 'purchase').unitPrice).toBe('60000')
    expect(line.itemId).toBe('')
  })

  it('validateLines ignores blank lines and flags bad ones', () => {
    const ok = { ...createEmptyLine(), itemId: 'item-1', unitPrice: '10' }
    const bad = { ...createEmptyLine(), description: 'Jasa', qty: '0', taxRate: '120' }
    const errs = validateLines([createEmptyLine(), ok, bad], MSG, { requireItem: true })
    expect(Object.keys(errs)).toEqual([bad.key])
    expect(errs[bad.key]).toEqual({ item: 'item!', qty: 'qty!', taxRate: 'tax!' })
  })

  it('payload builders and totals', () => {
    const l1 = {
      ...createEmptyLine(),
      itemId: 'item-1',
      description: 'Widget',
      qty: '2',
      unitPrice: '100000',
    }
    const l2 = { ...createEmptyLine(), description: 'Ongkir', unitPrice: '5000', taxRate: '0' }
    expect(toDocumentLinePayload([l1, l2, createEmptyLine()])).toEqual([
      { itemId: 'item-1', description: 'Widget', qty: '2', unitPrice: '100000', taxRate: '11' },
      { description: 'Ongkir', qty: '1', unitPrice: '5000', taxRate: '0' },
    ])
    expect(toInvoiceLinePayload([l1, l2])).toEqual([
      { itemId: 'item-1', qty: '2', unitPrice: '100000', taxRate: '11' },
    ])
    expect(linesTotals([l1, l2])).toEqual({
      subtotal: '205000.0000',
      tax: '22000.0000',
      total: '227000.0000',
    })
  })

  it('totals round the tax like the core: per rate, per currency, tax inside or on top', () => {
    const line = (qty: string, unitPrice: string, taxRate: string, taxCodeId = '') => ({
      ...createEmptyLine(taxRate),
      itemId: 'item-1',
      qty,
      unitPrice,
      taxCodeId,
    })
    const idr = { currency: 'IDR', baseCurrency: 'IDR' }
    // 10 x 16,650 with 11 % inside.
    expect(linesTotals([line('10', '16650', '11')], { ...idr, pricesIncludeTax: true })).toEqual({
      subtotal: '150000.0000',
      tax: '16500.0000',
      total: '166500.0000',
    })
    // 19,999.99 x 11 % = 2,199.9989: whole rupiah, rounded down.
    const odd = [line('1', '19999.99', '11')]
    expect(linesTotals(odd, idr).tax).toBe('2199.0000')
    expect(linesTotals(odd, { ...idr, rounding: 'half_up' }).tax).toBe('2200.0000')
    // Another currency always rounds half-up, to its own decimals.
    expect(linesTotals(odd, { ...idr, currency: 'KWD' }).tax).toBe('2199.9990')
    // One rate is rounded once; two codes with that rate are rounded twice.
    const cents = (a: string, b: string) => [line('1', '0.05', '10', a), line('1', '0.05', '10', b)]
    const usd = { currency: 'USD', baseCurrency: 'USD', rounding: 'half_up' as const }
    expect(linesTotals(cents('x', 'x'), usd).tax).toBe('0.0100')
    expect(linesTotals(cents('x', 'y'), usd).tax).toBe('0.0200')
    // The last line of a rate takes what the others left.
    const shares = [line('1', '11100', '11'), line('2', '5000', '11')]
    const amounts = documentAmounts(shares, { ...idr, pricesIncludeTax: true })
    expect(shares.map((l) => amounts.byKey[l.key]?.tax)).toEqual(['1100.0000', '990.0000'])
    expect(amounts.subtotal).toBe('19010.0000')
  })

  it('linesFromServer normalizes decimals and makes new keys', () => {
    const drafts = linesFromServer(
      [{ itemId: 'item-2', qty: '3.0000', unitCost: '20000.0000', taxRate: '11.0000' }],
      ITEMS
    )
    expect(drafts[0]).toMatchObject({
      itemId: 'item-2',
      description: 'Gadget',
      qty: '3',
      unitPrice: '20000',
      taxRate: '11',
    })
  })
})

function Editor({ side, initial }: { side: 'sales' | 'purchase'; initial?: LineDraft[] }) {
  const [lines, setLines] = useState<LineDraft[]>(initial ?? [createEmptyLine()])
  return (
    <>
      <LineItemsEditor
        lines={lines}
        onChange={setLines}
        items={ITEMS}
        side={side}
        currency="IDR"
        testIdPrefix="ed"
      />
      <pre data-testid="state">{JSON.stringify(lines.map(({ key: _k, ...r }) => r))}</pre>
    </>
  )
}

describe('LineItemsEditor', () => {
  it('sales: picks sellPrice, shows "Unit price", adds and removes lines', async () => {
    render(
      <Providers>
        <Editor side="sales" />
      </Providers>
    )
    expect(screen.getByText('Unit price')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('ed-line-item-0'))
    await userEvent.click(await screen.findByTestId('ed-line-item-0-option-item-1'))
    expect(JSON.parse(screen.getByTestId('state').textContent ?? '[]')[0]).toMatchObject({
      itemId: 'item-1',
      unitPrice: '100000',
      taxRate: '11',
    })
    expect(screen.getByTestId('ed-line-total-0')).toHaveTextContent('Rp 111,000')
    await userEvent.click(screen.getByTestId('ed-add-line'))
    expect(screen.getByTestId('ed-line-1')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('ed-line-remove-0'))
    expect(screen.queryByTestId('ed-line-1')).toBeNull()
  })

  it('purchase: picks defaultCost and labels the column "Unit cost"', async () => {
    render(
      <Providers>
        <Editor side="purchase" />
      </Providers>
    )
    expect(screen.getByText('Unit cost')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('ed-line-item-0'))
    await userEvent.click(await screen.findByTestId('ed-line-item-0-option-item-1'))
    expect(JSON.parse(screen.getByTestId('state').textContent ?? '[]')[0].unitPrice).toBe('60000')
  })

  it('inline "+ Tambah baru" creates an item and selects it', async () => {
    const createInventoryItem = vi.fn(async () => ({
      ok: true,
      item: { ...ITEMS[1], id: 'item-new', name: 'Baut' },
    }))
    installApi({ createInventoryItem })
    render(
      <Providers>
        <Editor side="sales" />
      </Providers>
    )
    await userEvent.click(screen.getByTestId('ed-line-item-0'))
    await userEvent.type(screen.getByTestId('ed-line-item-0-search'), 'Baut')
    await userEvent.click(screen.getByTestId('ed-line-item-0-create'))
    expect(
      (screen.getByTestId('ed-line-item-0-create-dialog-name') as HTMLInputElement).value
    ).toBe('Baut')
    await userEvent.click(screen.getByTestId('ed-line-item-0-create-dialog-submit'))
    await waitFor(() =>
      expect(createInventoryItem).toHaveBeenCalledWith({ name: 'Baut', uom: 'pcs' })
    )
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('state').textContent ?? '[]')[0].itemId).toBe('item-new')
    )
  })
})

describe('PartyCombobox', () => {
  it('creates a customer inline and selects it', async () => {
    const saveCustomer = vi.fn(async () => ({
      ok: true,
      customer: { ...CUSTOMERS[0], id: 'c-new', name: 'PT Baru' },
    }))
    installApi({ saveCustomer })
    const onChange = vi.fn()
    const onCreated = vi.fn()
    render(
      <Providers>
        <PartyCombobox
          kind="customer"
          parties={CUSTOMERS}
          value=""
          onChange={onChange}
          onCreated={onCreated}
          testId="pc"
        />
      </Providers>
    )
    await userEvent.click(screen.getByTestId('pc'))
    await userEvent.type(screen.getByTestId('pc-search'), 'PT Baru')
    await userEvent.click(screen.getByTestId('pc-create'))
    await userEvent.click(screen.getByTestId('pc-create-dialog-submit'))
    await waitFor(() =>
      expect(saveCustomer).toHaveBeenCalledWith({
        name: 'PT Baru',
        defaultCurrency: 'IDR',
        paymentTermsDays: 30,
      })
    )
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith('c-new', expect.objectContaining({ id: 'c-new' }))
    )
    expect(onCreated).toHaveBeenCalled()
  })

  it('supplier kind uses saveSupplier and supplier copy', async () => {
    const saveSupplier = vi.fn(async () => ({
      ok: true,
      supplier: { ...CUSTOMERS[0], id: 's-new' },
    }))
    installApi({ saveSupplier })
    render(
      <Providers>
        <PartyCombobox kind="supplier" parties={[]} value="" onChange={vi.fn()} testId="ps" />
      </Providers>
    )
    expect(screen.getByTestId('ps')).toHaveTextContent('Select supplier')
    await userEvent.click(screen.getByTestId('ps'))
    await userEvent.click(screen.getByTestId('ps-create'))
    await userEvent.click(screen.getByTestId('ps-create-dialog-submit'))
    expect(await screen.findByText('Name is required')).toBeInTheDocument()
    await userEvent.type(screen.getByTestId('ps-create-dialog-name'), 'CV Pemasok')
    await userEvent.click(screen.getByTestId('ps-create-dialog-submit'))
    await waitFor(() => expect(saveSupplier).toHaveBeenCalled())
  })
})

describe('RecordPaymentDialog', () => {
  it('defaults to the balance, today and Bank; validates; Enter submits', async () => {
    const onSubmit = vi.fn(async (_v: unknown) => true)
    const now = new Date(2026, 9, 12)
    render(
      <Providers>
        <RecordPaymentDialog
          open
          onOpenChange={vi.fn()}
          side="purchase"
          documentNumber="BILL-1"
          currency="IDR"
          balance="250000.0000"
          now={now}
          onSubmit={onSubmit}
          testId="rp"
        />
      </Providers>
    )
    expect(screen.getByText('Pay bill')).toBeInTheDocument()
    expect((screen.getByTestId('rp-date') as HTMLInputElement).value).toBe('2026-10-12')
    expect(screen.getByTestId('rp-account')).toHaveTextContent('Bank (1110)')
    const amount = screen.getByTestId('rp-amount') as HTMLInputElement
    fireEvent.blur(amount)
    expect(amount.value).toBe('250,000')
    await userEvent.clear(amount)
    await userEvent.click(screen.getByTestId('rp-submit'))
    expect(await screen.findByText('Enter an amount above 0')).toBeInTheDocument()
    await userEvent.type(amount, '100000{enter}')
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0]?.[0]).toEqual({
      amount: '100000',
      paidAtUtc: Math.floor(now.getTime() / 1000),
      cashAccountCode: '1110',
    })
  })
})

describe('DocumentFilters', () => {
  it('matchesDocumentFilters applies status, party, overdue and date range', () => {
    const row = { displayStatus: 'posted', partyId: 'c1', date: '2026-10-05', isOverdue: true }
    expect(matchesDocumentFilters(row, EMPTY_DOCUMENT_FILTERS)).toBe(true)
    expect(matchesDocumentFilters(row, { ...EMPTY_DOCUMENT_FILTERS, statuses: ['paid'] })).toBe(
      false
    )
    expect(matchesDocumentFilters(row, { ...EMPTY_DOCUMENT_FILTERS, partyId: 'c2' })).toBe(false)
    expect(
      matchesDocumentFilters(
        { ...row, isOverdue: false },
        { ...EMPTY_DOCUMENT_FILTERS, overdueOnly: true }
      )
    ).toBe(false)
    expect(
      matchesDocumentFilters(row, {
        ...EMPTY_DOCUMENT_FILTERS,
        range: { from: '2026-10-01', to: '2026-10-05' },
      })
    ).toBe(true)
    expect(
      matchesDocumentFilters(row, {
        ...EMPTY_DOCUMENT_FILTERS,
        range: { from: '2026-10-06', to: '' },
      })
    ).toBe(false)
    expect(countByStatus([row, row, { ...row, displayStatus: 'draft' }])).toEqual({
      posted: 2,
      draft: 1,
    })
  })

  it('renders chips with counts, overdue toggle and reset', async () => {
    function Host() {
      const [v, setV] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)
      return (
        <>
          <DocumentFilters
            value={v}
            onChange={setV}
            statusOptions={[{ value: 'draft', label: 'Draf', count: 3 }]}
            partyKind="customer"
            parties={CUSTOMERS}
            showOverdue
            testId="df"
          />
          <pre data-testid="v">{JSON.stringify(v)}</pre>
        </>
      )
    }
    render(
      <Providers>
        <Host />
      </Providers>
    )
    expect(screen.getByTestId('df-status-draft')).toHaveTextContent('3')
    expect(screen.queryByTestId('df-reset')).toBeNull()
    await userEvent.click(screen.getByTestId('df-overdue'))
    expect(JSON.parse(screen.getByTestId('v').textContent ?? '{}').overdueOnly).toBe(true)
    await userEvent.click(screen.getByTestId('df-reset'))
    expect(JSON.parse(screen.getByTestId('v').textContent ?? '{}')).toEqual(EMPTY_DOCUMENT_FILTERS)
  })
})

describe('LinkedDocuments + AttachmentsPanel', () => {
  it('linked entries are clickable and show translated kinds', async () => {
    const onOpen = vi.fn()
    render(
      <Providers>
        <LinkedDocuments
          items={[
            {
              key: 'so',
              kind: 'order',
              number: 'SO-1',
              status: 'confirmed',
              rawStatus: true,
              onOpen,
            },
          ]}
        />
      </Providers>
    )
    expect(screen.getByText('Sales order')).toBeInTheDocument()
    expect(screen.getByText('Confirmed')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('linked-documents-so'))
    expect(onOpen).toHaveBeenCalled()
  })

  it('attachments list, add (cancel is silent), open and delete with confirmation', async () => {
    const api = {
      listAttachments: vi.fn(async () => ({
        ok: true,
        attachments: [
          {
            id: 'a1',
            entity: 'sales_invoice',
            entityId: 'inv-1',
            fileName: 'po.pdf',
            mime: 'application/pdf',
            sizeBytes: 2048,
            createdByUserId: null,
            createdAt: 1_700_000_000,
          },
        ],
      })),
      addAttachment: vi.fn(async () => ({ ok: false, code: 'ATTACHMENT_CANCELLED', message: 'x' })),
      openAttachment: vi.fn(async () => ({ ok: true })),
      deleteAttachment: vi.fn(async () => ({ ok: true })),
    }
    installApi(api)
    render(
      <Providers>
        <AttachmentsPanel entity="sales_invoice" entityId="inv-1" />
      </Providers>
    )
    expect(await screen.findByText('po.pdf')).toBeInTheDocument()
    expect(screen.getByTestId('attachments-item-a1')).toHaveTextContent('2.0 KB')
    await userEvent.click(screen.getByTestId('attachments-add'))
    await waitFor(() =>
      expect(api.addAttachment).toHaveBeenCalledWith({ entity: 'sales_invoice', entityId: 'inv-1' })
    )
    await userEvent.click(screen.getByTestId('attachments-open-a1'))
    expect(api.openAttachment).toHaveBeenCalledWith({ id: 'a1' })
    await userEvent.click(screen.getByTestId('attachments-delete-a1'))
    await userEvent.click(await screen.findByTestId('attachments-delete-confirm-confirm'))
    await waitFor(() => expect(api.deleteAttachment).toHaveBeenCalledWith({ id: 'a1' }))
    expect(formatBytes(1536, 'id')).toBe('1,5 KB')
  })
})
