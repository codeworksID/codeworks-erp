/**
 * First-run setup: language, account, business. A new install opens here,
 * and comes back to the business step when the app was closed before it.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/renderer/src/App'
import type { ErpApi } from '../src/shared/erp-api'

const USER = { id: 'u1', username: 'owner', role: 'admin' as const }
const PROFILE = { name: '', address: '', phone: '', email: '', npwp: '', logoDataUrl: null }

let created: boolean
let call: ReturnType<typeof vi.fn>
let updateCompanyProfile: ReturnType<typeof vi.fn>
let setSetting: ReturnType<typeof vi.fn>
let createInitialAdmin: ReturnType<typeof vi.fn>

function installApi() {
  call = vi.fn(async (channel: string) =>
    channel === 'region:apply'
      ? { ok: true, region: {} }
      : { ok: false, code: 'NOT_FOUND', message: 'stub' }
  )
  setSetting = vi.fn(async () => ({ ok: true }))
  updateCompanyProfile = vi.fn(async () => ({ ok: true }))
  createInitialAdmin = vi.fn(async () => {
    created = true
    return { ok: true, user: USER, token: 'tok' }
  })
  const known: Record<string, unknown> = {
    call,
    updateCompanyProfile,
    setSetting,
    createInitialAdmin,
    needsSetup: vi.fn(async () => ({ ok: true, needsSetup: !created })),
    validateSession: vi.fn(async () => ({ ok: true, user: USER })),
    getCompanyProfile: vi.fn(async () => ({ ok: true, profile: PROFILE })),
    getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
  }
  // Everything else on the shell answers "no".
  const api = new Proxy(known, {
    get: (target, key: string) =>
      key in target
        ? target[key]
        : key.startsWith('on')
          ? () => () => {}
          : async () => ({ ok: false }),
  })
  ;(window as Window & { api?: ErpApi }).api = api as unknown as ErpApi
}

const progress = () => screen.getByTestId('setup-progress').textContent

async function createAccount() {
  await userEvent.click(await screen.findByTestId('setup-start'))
  await userEvent.type(screen.getByTestId('setup-username'), 'owner')
  await userEvent.type(screen.getByTestId('setup-password'), 'river-stone-42')
  await userEvent.type(screen.getByTestId('setup-confirm'), 'river-stone-42')
  await userEvent.click(screen.getByTestId('setup-submit'))
  await screen.findByTestId('setup-region-step')
}

describe('first-run setup', () => {
  beforeEach(() => {
    window.localStorage.clear()
    created = false
    installApi()
  })

  it('opens in English, and speaks the language that is picked', async () => {
    render(<App />)
    expect(await screen.findByText('Welcome to CodeWorks ERP')).toBeInTheDocument()
    expect(screen.queryByTestId('login-page')).toBeNull()
    await userEvent.click(screen.getByTestId('setup-language-de'))
    expect(screen.getByText('Willkommen bei CodeWorks ERP')).toBeInTheDocument()
    expect(window.localStorage.getItem('erp.locale')).toBe('de')
  })

  it('ticks the password rules as they are met', async () => {
    render(<App />)
    await userEvent.click(await screen.findByTestId('setup-start'))
    const met = () =>
      [...screen.getByTestId('setup-rules').children].map((li) => li.getAttribute('data-met'))
    expect(met()).toEqual(['false', 'false', 'false'])
    await userEvent.type(screen.getByTestId('setup-username'), 'owner')
    await userEvent.type(screen.getByTestId('setup-password'), 'owner')
    expect(met()).toEqual(['false', 'false', 'false'])
    await userEvent.type(screen.getByTestId('setup-password'), '-2026')
    expect(met()).toEqual(['true', 'true', 'false'])
    await userEvent.type(screen.getByTestId('setup-confirm'), 'owner-2026')
    expect(met()).toEqual(['true', 'true', 'true'])
  })

  it('creates the account, saves the business and the modules, then opens the app', async () => {
    render(<App />)
    await createAccount()
    expect(createInitialAdmin).toHaveBeenCalledWith({
      username: 'owner',
      password: 'river-stone-42',
    })
    expect(progress()).toBe('Step 3 of 4')
    expect(screen.getByTestId('setup-invoice-preview')).toHaveTextContent('Your business name')
    await userEvent.type(screen.getByTestId('setup-company'), 'Toko Maju')
    expect(screen.getByTestId('setup-invoice-preview')).toHaveTextContent('Toko Maju')
    await userEvent.click(screen.getByTestId('setup-region-submit'))
    expect(await screen.findByTestId('setup-modules-step')).toHaveTextContent('Settings > Modules')
    expect(screen.getByTestId('setup-modules-submit')).toBeDisabled()
    await userEvent.click(screen.getByTestId('setup-type-shop'))
    expect(screen.getByTestId('setup-module-pos')).toBeChecked()
    await userEvent.click(screen.getByTestId('setup-module-crm'))
    await userEvent.click(screen.getByTestId('setup-modules-submit'))
    await waitFor(() => expect(screen.queryByTestId('setup-page')).toBeNull())
    expect(setSetting).toHaveBeenCalledWith({
      key: 'modules.disabled',
      value: JSON.stringify([
        'assets',
        'projects',
        'construction',
        'payroll',
        'manufacturing',
        'hr',
      ]),
    })
    expect(call).toHaveBeenCalledWith(
      'region:apply',
      expect.objectContaining({ fiscalYearStartMonth: 1 })
    )
    expect(updateCompanyProfile).toHaveBeenCalledWith({ ...PROFILE, name: 'Toko Maju' })
    expect(await screen.findByTestId('app-shell-nav')).toBeInTheDocument()
    expect(window.localStorage.getItem('erp.setup.pending')).toBeNull()
  })

  it('comes back to the business step after the app was closed', async () => {
    const first = render(<App />)
    await createAccount()
    first.unmount()
    render(<App />)
    expect(await screen.findByTestId('setup-region-step')).toBeInTheDocument()
    expect(screen.queryByTestId('app-shell-nav')).toBeNull()
  })

  it('stays on the business step when it cannot be saved', async () => {
    updateCompanyProfile.mockResolvedValueOnce({ ok: false, code: 'X', message: 'no' })
    render(<App />)
    await createAccount()
    await userEvent.type(screen.getByTestId('setup-company'), 'Toko Maju')
    await userEvent.click(screen.getByTestId('setup-region-submit'))
    expect(await screen.findByTestId('setup-region-error')).toHaveTextContent('try again')
    expect(window.localStorage.getItem('erp.setup.pending')).toBe('1')
  })
})
