/**
 * LoginPage copy + layout: Indonesian-first, truthful feature list (no
 * AES-256 / FIFO claims), no English "Sign In" badge in ID mode, and the
 * forgot-password help shown, and no licence link.
 */
import { render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProvider } from '../src/renderer/auth/AuthContext'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { LoginPage } from '../src/renderer/pages/auth/LoginPage'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

function Harness() {
  const { route } = useRoute()
  return (
    <div>
      <span data-testid="route">{route}</span>
      <LoginPage />
    </div>
  )
}

function mount(locale: 'id' | 'en') {
  const w = window as Window & { api?: ErpApi }
  w.api = {
    login: vi.fn(async () => ({ ok: false, reason: 'invalid_credentials' })),
    validateSession: vi.fn(async () => ({ ok: false })),
    logout: vi.fn(async () => ({ ok: true })),
    needsSetup: vi.fn(async () => ({ ok: true, needsSetup: false })),
  } as unknown as ErpApi
  return render(
    <LocaleProvider initialLocale={locale}>
      <AuthProvider>
        <RouteProvider initialRoute="dashboard">
          <Harness />
        </RouteProvider>
      </AuthProvider>
    </LocaleProvider>
  )
}

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe('LoginPage — copy', () => {
  it('ID mode: Indonesian title, no English "Sign In" badge, translated placeholders', async () => {
    mount('id')
    const card = await screen.findByTestId('login-page')
    expect(within(card).queryByText('Sign In')).toBeNull()
    expect(within(card).queryByText(/Enter your workspace credentials/)).toBeNull()
    expect(within(card).getByTestId('login-submit')).toHaveTextContent('Masuk')
    expect(screen.getByTestId('login-username')).toHaveAttribute(
      'placeholder',
      'Nama pengguna Anda'
    )
    expect(screen.getByTestId('login-password')).toHaveAttribute('placeholder', 'Kata sandi Anda')
  })

  it('feature list only makes claims the product delivers', async () => {
    mount('id')
    const features = await screen.findByTestId('login-features')
    expect(features).toHaveTextContent('Laba Rugi')
    expect(features).toHaveTextContent('Neraca')
    expect(features).toHaveTextContent('rata-rata bergerak')
    expect(document.body.textContent).not.toMatch(/AES-256|FIFO|GAAP|zero cloud/i)
  })

  it('shows forgot-password help and no licence link', async () => {
    mount('id')
    const forgot = await screen.findByTestId('login-forgot-password')
    expect(forgot).toHaveTextContent('Lupa kata sandi?')
    expect(screen.queryByTestId('login-activate-license')).toBeNull()
    expect(document.body.textContent).not.toMatch(/lisensi|license/i)
  })

  it('EN mode renders English copy', async () => {
    mount('en')
    expect(await screen.findByTestId('login-forgot-password')).toHaveTextContent(
      'Forgot your password?'
    )
    expect(screen.getByTestId('login-submit')).toHaveTextContent('Sign in')
  })
})
