/**
 * AuthContext in single-user mode: boot signs in through auth:autoLogin
 * when main says it applies (no stored session needed), the idle lock is
 * off, and installs with several users still land on the login page.
 */
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProvider, useAuth } from '../src/renderer/auth/AuthContext'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import type { ErpApi } from '../src/shared/erp-api'

const USER = { id: 'u1', username: 'owner', role: 'admin' as const }

function mount(mode: { singleUser: boolean; autoLoginEnabled: boolean; autoLogin: boolean }) {
  const api = {
    getAuthMode: vi.fn(async () => ({ ok: true as const, ...mode })),
    autoLogin: vi.fn(async () =>
      mode.autoLogin
        ? { ok: true as const, user: USER, token: 'auto-tok', expiresAt: 4_000_000_000 }
        : { ok: false as const, reason: 'unavailable' as const }
    ),
    validateSession: vi.fn(async () => ({ ok: false as const })),
    lock: vi.fn(async () => ({ ok: true as const })),
    logout: vi.fn(async () => ({ ok: true as const })),
  }
  ;(window as Window & { api?: ErpApi }).api = api as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="en">
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </LocaleProvider>
  )
  return api
}

function Probe() {
  const { status, user, isLocked, mode } = useAuth()
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="user">{user?.username ?? 'none'}</span>
      <span data-testid="locked">{String(isLocked)}</span>
      <span data-testid="single">{String(mode?.singleUser ?? null)}</span>
    </div>
  )
}

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  window.localStorage.clear()
  vi.useRealTimers()
})

describe('AuthContext — single-user mode', () => {
  it('boot signs the sole admin in without the login page and stores the session', async () => {
    const api = mount({ singleUser: true, autoLoginEnabled: true, autoLogin: true })
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))
    expect(screen.getByTestId('user')).toHaveTextContent('owner')
    expect(screen.getByTestId('single')).toHaveTextContent('true')
    expect(api.autoLogin).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem('erp.session')).toBe('auto-tok')
  })

  it('does not idle-lock while auto sign-in is active', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const api = mount({ singleUser: true, autoLoginEnabled: true, autoLogin: true })
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))
    act(() => {
      vi.advanceTimersByTime(20 * 60 * 1000)
    })
    expect(screen.getByTestId('locked')).toHaveTextContent('false')
    expect(api.lock).not.toHaveBeenCalled()
  })

  it('several users → login page, autoLogin never called', async () => {
    const api = mount({ singleUser: false, autoLoginEnabled: true, autoLogin: false })
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('anonymous'))
    expect(api.autoLogin).not.toHaveBeenCalled()
  })
})
