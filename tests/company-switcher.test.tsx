/**
 * The company switcher and the Companies tab (plan multi-company, D15).
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CompanySwitcher } from '../src/renderer/components/CompanySwitcher'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { CompaniesTab } from '../src/renderer/pages/settings/CompaniesTab'
import { CompaniesProvider } from '../src/renderer/state/Companies'
import type { ErpApi } from '../src/shared/erp-api'
import type { CompanyItem } from '../src/shared/ipc-modules/companies'

const ALPHA: CompanyItem = {
  id: 1,
  name: 'Alpha',
  role: 'admin',
  isCurrent: true,
  country: 'ID',
  baseCurrency: 'IDR',
  available: true,
}
const BETA: CompanyItem = {
  ...ALPHA,
  id: 2,
  name: 'Beta',
  isCurrent: false,
  country: 'US',
  baseCurrency: 'USD',
}

type Answer = Record<string, unknown>

/** `window.api.call` answering from a table; unknown channels fail. */
function mockApi(answers: Record<string, Answer>) {
  const call = vi.fn(async (channel: string, _request: unknown) => {
    const answer = answers[channel]
    if (!answer) throw new Error(`no answer for ${channel}`)
    return answer
  })
  Object.defineProperty(window, 'api', {
    value: { call } as unknown as ErpApi,
    configurable: true,
  })
  return call
}

function mount(children: ReactNode) {
  return render(
    <LocaleProvider>
      <ToastRoot>
        <CompaniesProvider>{children}</CompaniesProvider>
      </ToastRoot>
    </LocaleProvider>
  )
}

const list = (...companies: CompanyItem[]) => ({ ok: true, companies })

beforeEach(() => {
  window.localStorage.clear()
  window.localStorage.setItem('erp.locale', 'en')
  window.location.hash = '#/sales'
})

describe('CompanySwitcher', () => {
  it('lists the companies and moves the session to the chosen one', async () => {
    const call = mockApi({
      'companies:list': list(ALPHA, BETA),
      'companies:switch': { ok: true, company: { ...BETA, isCurrent: true } },
    })
    const reload = vi.fn()
    mount(<CompanySwitcher reload={reload} />)
    await userEvent.click(await screen.findByTestId('company-switcher'))
    expect(screen.getByTestId('company-switcher-item-1')).toHaveTextContent('Alpha')
    await userEvent.click(screen.getByTestId('company-switcher-item-2'))
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(call).toHaveBeenCalledWith('companies:switch', { companyId: 2 })
    expect(window.location.hash).toBe('#/')
  })

  it('shows why a switch was refused and does not reload', async () => {
    mockApi({
      'companies:list': list(ALPHA, BETA),
      'companies:switch': { ok: false, code: 'COMPANY_NOT_FOUND', message: 'company_not_found: 2' },
    })
    const reload = vi.fn()
    mount(<CompanySwitcher reload={reload} />)
    await userEvent.click(await screen.findByTestId('company-switcher'))
    await userEvent.click(screen.getByTestId('company-switcher-item-2'))
    expect(await screen.findByText(/no longer have access to this company/i)).toBeInTheDocument()
    expect(screen.queryByText(/company_not_found/)).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  it('reloads when the call throws: the session may have moved all the same', async () => {
    // No answer for companies:switch, so the call rejects.
    mockApi({ 'companies:list': list(ALPHA, BETA) })
    const reload = vi.fn()
    mount(<CompanySwitcher reload={reload} />)
    await userEvent.click(await screen.findByTestId('company-switcher'))
    await userEvent.click(screen.getByTestId('company-switcher-item-2'))
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  })

  it('disables a company whose file is missing', async () => {
    const call = mockApi({
      'companies:list': list(ALPHA, { ...BETA, available: false, country: '', baseCurrency: '' }),
    })
    mount(<CompanySwitcher />)
    await userEvent.click(await screen.findByTestId('company-switcher'))
    expect(screen.getByTestId('company-switcher-item-2')).toHaveAttribute('data-disabled')
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('is hidden for staff with one company', async () => {
    const call = mockApi({ 'companies:list': list({ ...ALPHA, role: 'user' }) })
    mount(<CompanySwitcher />)
    await waitFor(() => expect(call).toHaveBeenCalled())
    expect(screen.queryByTestId('company-switcher')).toBeNull()
  })
})

describe('CompaniesTab', () => {
  it('offers a new company only to an admin of the main company', async () => {
    mockApi({
      'companies:list': list(
        { ...ALPHA, role: 'user', isCurrent: false },
        { ...BETA, isCurrent: true }
      ),
    })
    mount(<CompaniesTab />)
    expect(await screen.findByTestId('company-row-2')).toBeInTheDocument()
    expect(screen.queryByTestId('company-new')).toBeNull()
    expect(screen.getByText(/Only an administrator of the main company/)).toBeInTheDocument()
  })

  it('renames the open company', async () => {
    const call = mockApi({
      'companies:list': list(ALPHA),
      'companies:rename': { ok: true, company: { ...ALPHA, name: 'Gamma' } },
    })
    mount(<CompaniesTab />)
    const name = await screen.findByTestId('company-rename-name')
    await waitFor(() => expect(name).toHaveValue('Alpha'))
    expect(screen.getByTestId('company-rename-save')).toBeDisabled()
    await userEvent.clear(name)
    await userEvent.type(name, ' Gamma ')
    await userEvent.click(screen.getByTestId('company-rename-save'))
    await waitFor(() => expect(call).toHaveBeenCalledWith('companies:rename', { name: 'Gamma' }))
  })
})
