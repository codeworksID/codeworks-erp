import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import Decimal from 'decimal.js'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askDelete, ConfirmHost } from '../src/renderer/components/ui/confirm-host'
import { Dialog, DialogContent, DialogTitle } from '../src/renderer/components/ui/dialog'
import { setActiveLanguage } from '../src/renderer/i18n/active'
import { MESSAGES } from '../src/renderer/i18n/catalog'
import { LocaleProvider, translate } from '../src/renderer/i18n/LocaleProvider'
import { catalogForRegion } from '../src/renderer/i18n/regionCatalog'
import { plainError } from '../src/renderer/lib/plainError'
import { quickCash } from '../src/renderer/pages/pos/PosPage'
import { UI_LOCALES } from '../src/shared/locales'

const US = { country: 'US', baseCurrency: 'USD', taxLabel: 'Sales tax', taxIdLabel: 'EIN' }
const ID = { country: 'ID', baseCurrency: 'IDR', taxLabel: 'PPN', taxIdLabel: 'NPWP' }

describe('wording by company region', () => {
  it('leaves an Indonesian company alone', () => {
    expect(catalogForRegion(MESSAGES.en, ID)).toBe(MESSAGES.en)
  })

  it('names the own currency and taxes elsewhere', () => {
    const out = catalogForRegion(MESSAGES.en, US)
    expect(out['company.npwp']).toBe('EIN')
    expect(out['payroll.tab.settings']).toBe('Rates')
    expect(out['settings.fx.rateLabel']).toContain('USD per 1')
  })

  it('shows no Indonesian tax on the screens every company uses', () => {
    const seen = /\b(BPJS|PPN|PPh|NPWP|IDR|Rupiah|Kasbon|THR)\b/i
    for (const locale of UI_LOCALES) {
      const out = catalogForRegion(MESSAGES[locale], US)
      for (const key of [
        'payroll.desc',
        'payroll.tab.settings',
        'payroll.emp.desc',
        'projects.form.tax',
        'projects.form.pph23',
        'projects.wh.hint23',
        'modules.desc.payroll',
        'modules.desc.construction',
        'settings.currencyHint',
      ]) {
        if (locale === 'id' && key === 'payroll.desc') continue
        expect(out[key], `${locale} ${key}`).not.toMatch(seen)
      }
    }
  })
})

describe('cashier quick cash', () => {
  const amounts = (due: string, isId: boolean) =>
    quickCash(new Decimal(due), isId).map((n) => n.toNumber())

  it('offers rupiah notes in Indonesia', () => {
    expect(amounts('47500', true)).toEqual([50000, 100000])
  })

  it('offers amounts near the total elsewhere', () => {
    expect(amounts('4.75', false)).toEqual([5, 10, 20])
    expect(amounts('0.80', false)).toEqual([5, 10, 20])
    expect(amounts('63', false)).toEqual([100, 200, 500])
    expect(amounts('1980', false)).toEqual([2000, 5000, 10000])
  })
})

describe('plainError', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    setActiveLanguage((key, vars) => translate(MESSAGES.en, 'en-US', key, vars), 'en')
  })
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['invalid_cost: rTR8T42yJq1UjLZx2AVzB', 'errors.plain.invalid'],
    ['project_not_found: rTR8T42yJq1UjLZx2AVzB', 'errors.plain.missing'],
    ['account_code_exists', 'errors.plain.taken'],
    ['receipt_has_no_lines', 'errors.plain.incomplete'],
    ['invoice_not_posted: rTR8T42yJq1UjLZx2AVzB', 'errors.plain.state'],
    ['insufficient_stock: item abc on-hand 30', 'commerce.err.insufficient_stock'],
    ['IPC payload failed schema validation for channel "x" (bad)', 'errors.plain.invalid'],
    ["EPERM: operation not permitted, open 'C:/x'", 'errors.plain.file'],
    ['SQLITE_BUSY: database is locked', 'errors.plain.unexpected'],
  ])('turns %s into words', (raw, key) => {
    expect(plainError({ message: raw })).toBe(MESSAGES.en[key])
    expect(plainError(new Error(raw))).toBe(MESSAGES.en[key])
  })

  it('names the record when the engine does', () => {
    expect(plainError('account_code_exists: 1100')).toBe(
      `${MESSAGES.en['errors.plain.taken']} (1100)`
    )
  })

  it('keeps a message that is already a sentence', () => {
    expect(plainError('The server refused the password.')).toBe('The server refused the password.')
  })
})

describe('questions before losing something', () => {
  afterEach(cleanup)

  it('askDelete answers with the chosen button', async () => {
    render(
      <LocaleProvider initialLocale="en">
        <ConfirmHost />
      </LocaleProvider>
    )
    const first = askDelete('INV-1')
    fireEvent.click(await screen.findByTestId('confirm-action-cancel'))
    expect(await first).toBe(false)
    const second = askDelete('INV-1')
    expect(await screen.findByText('Delete INV-1?')).toBeTruthy()
    fireEvent.click(screen.getByTestId('confirm-action-confirm'))
    expect(await second).toBe(true)
  })

  function Form() {
    const [open, setOpen] = useState(true)
    return (
      <LocaleProvider initialLocale="en">
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>Form</DialogTitle>
            <input data-testid="name" />
          </DialogContent>
        </Dialog>
        <ConfirmHost />
      </LocaleProvider>
    )
  }

  it('Escape closes an untouched dialog at once', async () => {
    render(<Form />)
    fireEvent.keyDown(screen.getByTestId('name'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('name')).toBeNull())
  })

  it('Escape asks first once something was typed', async () => {
    render(<Form />)
    fireEvent.input(screen.getByTestId('name'), { target: { value: 'Ann' } })
    fireEvent.keyDown(screen.getByTestId('name'), { key: 'Escape' })
    fireEvent.click(await screen.findByTestId('confirm-action-cancel'))
    expect(screen.getByTestId('name')).toBeTruthy()
    fireEvent.keyDown(screen.getByTestId('name'), { key: 'Escape' })
    fireEvent.click(await screen.findByTestId('confirm-action-confirm'))
    await waitFor(() => expect(screen.queryByTestId('name')).toBeNull())
  })
})
