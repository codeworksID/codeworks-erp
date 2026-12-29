/**
 * Settings › E-invoicing and the customer's e-invoice section (plan
 * e-invoicing, TODO 9).
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { PartyFormDialog } from '../src/renderer/pages/masters/PartyFormDialog'
import { EinvoicingTab } from '../src/renderer/pages/settings/EinvoicingTab'
import type { ErpApi } from '../src/shared/erp-api'

const CONFIG = {
  endpointScheme: '9930',
  endpointId: 'DE123456789',
  vatId: 'DE123456789',
  legalId: null,
  legalIdScheme: null,
  street: 'Hauptstrasse 1',
  city: 'Berlin',
  postalCode: '10115',
  paymentAccountId: null,
  paymentAccountName: null,
  paymentBic: null,
  defaultFormat: 'peppol-bis-3',
  taxCategories: [
    {
      taxCodeId: 'old',
      taxCode: 'OLD',
      category: 'E',
      exemptionReasonCode: 'VATEX-EU-132',
      exemptionReason: null,
    },
  ],
  updatedAt: 1,
}
const PARTY = {
  customerId: 'c-1',
  endpointScheme: '0088',
  endpointId: '4000001123452',
  vatId: null,
  legalId: null,
  legalIdScheme: null,
  countryCode: 'DE',
  street: null,
  city: null,
  postalCode: null,
  buyerReference: 'PO-1',
  updatedAt: 1,
}
const CUSTOMER = {
  id: 'c-1',
  code: 'C-1',
  name: 'Muster KG',
  email: null,
  phone: null,
  address: null,
  defaultCurrency: 'IDR',
  taxId: null,
  paymentTermsDays: 30,
}

const replies: Record<string, unknown> = {}
const call = vi.fn(async (channel: string, _payload: unknown) => replies[channel])
const saveCustomer = vi.fn(async (_payload: unknown) => ({ ok: true, customer: CUSTOMER }))

function show(node: React.ReactNode) {
  ;(window as Window & { api?: ErpApi }).api = {
    call,
    saveCustomer,
    peekSequence: vi.fn(async () => ({ ok: false })),
    listSequences: vi.fn(async () => ({ ok: true, sequences: [] })),
  } as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>{node}</ToastRoot>
    </LocaleProvider>
  )
}

const payloadOf = (channel: string) => call.mock.calls.find(([c]) => c === channel)?.[1]

describe('e-invoice identity screens', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    replies['einvoice:getConfig'] = { ok: true, config: CONFIG }
    replies['taxes:list'] = {
      ok: true,
      taxCodes: [{ id: 't-19', code: 'UST19', name: 'USt 19 %', rate: '19', isActive: true }],
      defaults: { salesCodeId: null, purchaseCodeId: null },
    }
    replies['einvoice:setConfig'] = { ok: true, config: CONFIG }
    replies['einvoice:getPartySettings'] = { ok: true, settings: PARTY }
    replies['einvoice:setPartySettings'] = { ok: true, settings: PARTY }
  })

  it('checks identifiers before saving and keeps mappings of inactive tax codes', async () => {
    show(<EinvoicingTab />)
    const legalId = await screen.findByTestId('einvoicing-legalId')
    await waitFor(() =>
      expect((screen.getByTestId('einvoicing-endpointId') as HTMLInputElement).value).toBe(
        'DE123456789'
      )
    )
    await userEvent.type(legalId, 'HRB 1')
    await userEvent.click(screen.getByTestId('einvoicing-save'))
    expect(screen.getByRole('alert').textContent).toContain('Use only letters')
    expect(payloadOf('einvoice:setConfig')).toBeUndefined()

    await userEvent.clear(legalId)
    await userEvent.type(legalId, 'HRB1')
    await userEvent.click(screen.getByTestId('einvoicing-save'))
    await waitFor(() => expect(payloadOf('einvoice:setConfig')).toBeDefined())
    const { updatedAt: _ignored, ...rest } = CONFIG
    expect(payloadOf('einvoice:setConfig')).toEqual({
      ...rest,
      legalId: 'HRB1',
      taxCategories: [
        {
          taxCodeId: 'old',
          category: 'E',
          exemptionReasonCode: 'VATEX-EU-132',
          exemptionReason: null,
        },
      ],
    })
  })

  it('saves the customer first, then only changed e-invoice details', async () => {
    const onOpenChange = vi.fn()
    show(
      <PartyFormDialog
        kind="customer"
        open
        onOpenChange={onOpenChange}
        party={CUSTOMER as unknown as Parameters<typeof PartyFormDialog>[0]['party']}
      />
    )
    await userEvent.click(screen.getByTestId('customer-einvoice-toggle'))
    const reference = screen.getByTestId('customer-einvoice-reference') as HTMLInputElement
    await waitFor(() => expect(reference.value).toBe('PO-1'))

    // A wrong check digit stops the save on its own field.
    const endpoint = screen.getByTestId('customer-einvoice-endpointId')
    await userEvent.clear(endpoint)
    await userEvent.type(endpoint, '4000001123453')
    await userEvent.click(screen.getByTestId('customer-save'))
    expect(screen.getByRole('alert').textContent).toContain('check digit')
    expect(saveCustomer).not.toHaveBeenCalled()

    await userEvent.clear(endpoint)
    await userEvent.type(endpoint, '4000001123452')
    await userEvent.type(reference, '2')
    await userEvent.click(screen.getByTestId('customer-save'))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    const { updatedAt: _ignored, ...rest } = PARTY
    expect(payloadOf('einvoice:setPartySettings')).toEqual({ ...rest, buyerReference: 'PO-12' })
  })

  it('leaves e-invoice details alone when they were not touched', async () => {
    const onOpenChange = vi.fn()
    show(
      <PartyFormDialog
        kind="customer"
        open
        onOpenChange={onOpenChange}
        party={CUSTOMER as unknown as Parameters<typeof PartyFormDialog>[0]['party']}
      />
    )
    await userEvent.click(screen.getByTestId('customer-save'))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(payloadOf('einvoice:setPartySettings')).toBeUndefined()
  })
})
