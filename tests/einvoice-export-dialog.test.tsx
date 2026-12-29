/**
 * E-invoice export dialog (plan e-invoicing, TODO 9): checking lists the
 * rules and blocks the export while errors exist; a refusal is translated.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EinvoiceExportDialog } from '../src/renderer/components/einvoice/EinvoiceExportDialog'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import type { ErpApi } from '../src/shared/erp-api'

const replies: Record<string, unknown> = {}
const call = vi.fn(async (channel: string, _payload: unknown) => replies[channel])

const R010 = {
  rule: 'PEPPOL-EN16931-R010',
  severity: 'error',
  field: 'BT-49',
  message: 'Buyer electronic address (endpoint) is required.',
}
const W01 = {
  rule: 'ERP-W01',
  severity: 'warning',
  field: 'BT-130',
  message: 'Unit "zak" has no UN/ECE code; C62 (one) is used.',
}

function mount(props: Partial<Parameters<typeof EinvoiceExportDialog>[0]> = {}) {
  ;(window as Window & { api?: ErpApi }).api = { call } as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <EinvoiceExportDialog
          open
          onOpenChange={() => undefined}
          documentType="sales_invoice"
          documentId="inv-1"
          documentNumber="INV/2027/001"
          {...props}
        />
      </ToastRoot>
    </LocaleProvider>
  )
}

describe('EinvoiceExportDialog', () => {
  beforeEach(() => {
    call.mockClear()
    replies['einvoice:getConfig'] = { ok: true, config: { defaultFormat: 'pint-sg' } }
  })

  it('lists errors and warnings and blocks the export while errors exist', async () => {
    replies['einvoice:validate'] = {
      ok: true,
      format: 'pint-sg',
      valid: false,
      issues: [R010, W01],
    }
    mount()
    await waitFor(() =>
      expect(screen.getByTestId('einvoice-export-format').textContent).toContain('PINT SG')
    )
    await userEvent.type(screen.getByTestId('einvoice-export-reference'), 'PO-9')
    await userEvent.click(screen.getByTestId('einvoice-export-check'))

    const error = await screen.findByTestId('einvoice-issue-PEPPOL-EN16931-R010')
    expect(error.textContent).toContain('The customer has no e-invoice address.')
    expect(error.textContent).toContain('PEPPOL-EN16931-R010 · BT-49')
    expect(screen.getByTestId('einvoice-issue-ERP-W01').textContent).toContain('“zak”')
    expect((screen.getByTestId('einvoice-export-save') as HTMLButtonElement).disabled).toBe(true)
    expect(call).toHaveBeenCalledWith('einvoice:validate', {
      documentType: 'sales_invoice',
      documentId: 'inv-1',
      format: 'pint-sg',
      buyerReference: 'PO-9',
    })

    // Changing an input clears the old result.
    await userEvent.type(screen.getByTestId('einvoice-export-reference'), '1')
    expect(screen.queryByTestId('einvoice-issues')).toBeNull()
    expect((screen.getByTestId('einvoice-export-save') as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows the written path, and sends a credit note with its reason', async () => {
    replies['einvoice:export'] = {
      ok: true,
      format: 'pint-sg',
      path: 'C:/exports/einvoice.xml',
      warnings: [],
    }
    mount({ documentType: 'sales_credit_note', creditReason: 'Damaged goods' })
    await userEvent.click(screen.getByTestId('einvoice-export-save'))
    expect((await screen.findByTestId('einvoice-export-path')).textContent).toBe(
      'C:/exports/einvoice.xml'
    )
    expect(call).toHaveBeenCalledWith(
      'einvoice:export',
      expect.objectContaining({ documentType: 'sales_credit_note', reason: 'Damaged goods' })
    )
  })

  it('translates a refusal', async () => {
    replies['einvoice:export'] = {
      ok: false,
      code: 'EINVOICE_NOT_EXPORTABLE',
      message: 'einvoice_not_exportable: INV/2027/001',
    }
    mount()
    await userEvent.click(screen.getByTestId('einvoice-export-save'))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'INV/2027/001 has no e-invoice. Only posted invoices and credit notes do.'
    )
  })
})
