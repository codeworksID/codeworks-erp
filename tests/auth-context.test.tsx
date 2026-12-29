/**
 * AuthContext + LoginPage + LockScreen tests (plan todo 25).
 *
 * Cases (a)–(g) from the task brief:
 *   (a) login success stores session + sets user + navigates,
 *   (b) login invalid shows the error,
 *   (c) login throttled surfaces retryAfterSeconds,
 *   (d) session expired on boot → anonymous,
 *   (e) logout clears storage + anonymous + calls api,
 *   (f) 15-min inactivity sets isLocked,
 *   (g) unlock with correct password → unlocked; wrong → stays locked.
 *
 * window.api is MUTATED onto `window` (never reassigned) — see
 * learnings.md T17 gotcha 3. ErpApi props are readonly, so the fake is
 * built once and cast.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProvider, useAuth } from '../src/renderer/auth/AuthContext'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { LockScreen } from '../src/renderer/pages/auth/LockScreen'
import { LoginPage } from '../src/renderer/pages/auth/LoginPage'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

const USER = { id: 'u1', username: 'admin', role: 'admin' as const }
const TOKEN = 'tok-123'

interface ApiOptions {
  login?: (input: { username: string; password: string }) => Promise<unknown>
  validateSession?: (token: string) => Promise<unknown>
  logout?: (token: string) => Promise<unknown>
}

function buildFakeApi(opts: ApiOptions = {}): ErpApi {
  const fake = {
    login:
      opts.login ??
      vi.fn(async () => ({
        ok: true as const,
        user: USER,
        token: TOKEN,
      })),
    validateSession:
      opts.validateSession ??
      vi.fn(async () => ({
        ok: true as const,
        user: USER,
      })),
    logout:
      opts.logout ??
      vi.fn(async () => ({
        ok: true as const,
      })),
  }
  return fake as unknown as ErpApi
}

function mount(children: ReactNode, opts: ApiOptions = {}) {
  const api = buildFakeApi(opts)
  const w = window as Window & { api?: ErpApi }
  w.api = api
  return {
    api,
    ...render(
      <LocaleProvider initialLocale="en">
        <AuthProvider>{children}</AuthProvider>
      </LocaleProvider>
    ),
  }
}

/** Reads auth state and exposes buttons to drive it from a test. */
function AuthProbe() {
  const { user, status, isLocked, login, logout, lock, unlock } = useAuth()
  const [pw, setPw] = useState('')
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="user">{user?.username ?? 'none'}</span>
      <span data-testid="locked">{String(isLocked)}</span>
      <button type="button" data-testid="probe-login" onClick={() => void login('admin', pw)}>
        login
      </button>
      <button type="button" data-testid="probe-logout" onClick={() => void logout()}>
        logout
      </button>
      <button type="button" data-testid="probe-lock" onClick={() => lock()}>
        lock
      </button>
      <input
        data-testid="probe-pw"
        value={pw}
        onChange={(e) => setPw(e.target.value)}
        aria-label="password"
      />
      <button type="button" data-testid="probe-unlock" onClick={() => void unlock(pw)}>
        unlock
      </button>
    </div>
  )
}

/** LoginPage + a route readout so (a) can assert navigation. */
function LoginHarness() {
  const { route } = useRoute()
  return (
    <div>
      <span data-testid="route">{route}</span>
      <LoginPage />
    </div>
  )
}

function seedValidSession() {
  window.localStorage.setItem('erp.session', TOKEN)
  window.localStorage.setItem('erp.sessionUser', JSON.stringify(USER))
  window.localStorage.setItem('erp.sessionExpiresAt', String(Date.now() + 3600_000))
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  window.localStorage.clear()
  vi.useRealTimers()
})

describe('AuthContext — login (a/b/c)', () => {
  it('(a) login success stores session + sets user + navigates to dashboard', async () => {
    mount(
      <RouteProvider>
        <LoginHarness />
      </RouteProvider>
    )

    await userEvent.type(screen.getByTestId('login-username'), 'admin')
    await userEvent.type(screen.getByTestId('login-password'), 'correct')
    await userEvent.click(screen.getByTestId('login-submit'))

    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('dashboard'))

    expect(window.localStorage.getItem('erp.session')).toBe(TOKEN)
    expect(JSON.parse(window.localStorage.getItem('erp.sessionUser') ?? '{}')).toMatchObject({
      username: 'admin',
    })
    const expiresAt = Number(window.localStorage.getItem('erp.sessionExpiresAt'))
    expect(expiresAt).toBeGreaterThan(Date.now())
  })

  it('(b) login invalid shows the error', async () => {
    mount(
      <RouteProvider>
        <LoginPage />
      </RouteProvider>,
      {
        login: vi.fn(async () => ({ ok: false as const, reason: 'invalid_credentials' as const })),
      }
    )

    await userEvent.type(screen.getByTestId('login-username'), 'admin')
    await userEvent.type(screen.getByTestId('login-password'), 'wrong')
    await userEvent.click(screen.getByTestId('login-submit'))

    expect(await screen.findByTestId('login-error')).toBeInTheDocument()
  })

  it('(c) login throttled surfaces retryAfterSeconds', async () => {
    mount(
      <RouteProvider>
        <LoginPage />
      </RouteProvider>,
      {
        login: vi.fn(async () => ({
          ok: false as const,
          reason: 'throttled' as const,
          retryAfterSeconds: 42,
        })),
      }
    )

    await userEvent.type(screen.getByTestId('login-username'), 'admin')
    await userEvent.type(screen.getByTestId('login-password'), 'wrong')
    await userEvent.click(screen.getByTestId('login-submit'))

    const banner = await screen.findByTestId('login-throttled')
    expect(banner).toHaveTextContent('42')
  })
})

describe('AuthContext — boot + logout (d/e)', () => {
  it('(d) expired session on boot → anonymous + cleared storage', async () => {
    window.localStorage.setItem('erp.session', TOKEN)
    window.localStorage.setItem('erp.sessionUser', JSON.stringify(USER))
    window.localStorage.setItem('erp.sessionExpiresAt', String(Date.now() - 1000))

    mount(<AuthProbe />)

    expect(await screen.findByTestId('status')).toHaveTextContent('anonymous')
    expect(window.localStorage.getItem('erp.session')).toBeNull()
    expect(window.localStorage.getItem('erp.sessionUser')).toBeNull()
    expect(window.localStorage.getItem('erp.sessionExpiresAt')).toBeNull()
  })

  it('(e) logout clears storage + anonymous + calls api', async () => {
    seedValidSession()
    const { api } = mount(<AuthProbe />)

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))

    fireEvent.click(screen.getByTestId('probe-logout'))

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('anonymous'))
    expect(api.logout).toHaveBeenCalledWith({ token: TOKEN })
    expect(window.localStorage.getItem('erp.session')).toBeNull()
    expect(window.localStorage.getItem('erp.sessionUser')).toBeNull()
  })
})

describe('AuthContext — inactivity lock (f)', () => {
  it('locks after 15 minutes of no activity', async () => {
    vi.useFakeTimers()
    mount(<AuthProbe />)
    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'correct' } })
    fireEvent.click(screen.getByTestId('probe-login'))

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByTestId('status')).toHaveTextContent('authenticated')
    expect(screen.getByTestId('locked')).toHaveTextContent('false')

    act(() => {
      vi.advanceTimersByTime(15 * 60 * 1000)
    })

    expect(screen.getByTestId('locked')).toHaveTextContent('true')
  })

  it('activity at 14 minutes resets the 15-minute timer', async () => {
    vi.useFakeTimers()
    mount(<AuthProbe />)
    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'correct' } })
    fireEvent.click(screen.getByTestId('probe-login'))

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByTestId('status')).toHaveTextContent('authenticated')

    act(() => {
      vi.advanceTimersByTime(14 * 60 * 1000)
    })
    window.dispatchEvent(new MouseEvent('mousemove'))

    act(() => {
      vi.advanceTimersByTime(2 * 60 * 1000)
    })
    expect(screen.getByTestId('locked')).toHaveTextContent('false')

    act(() => {
      vi.advanceTimersByTime(15 * 60 * 1000)
    })
    expect(screen.getByTestId('locked')).toHaveTextContent('true')
  })
})

describe('AuthContext — lock screen (g)', () => {
  it('unlock with correct password → unlocked; wrong → stays locked', async () => {
    const loginMock = vi.fn(async ({ password }: { password: string }) => {
      if (password === 'correct') {
        return { ok: true as const, user: USER, token: TOKEN }
      }
      return { ok: false as const, reason: 'invalid_credentials' as const }
    })
    mount(<AuthProbe />, { login: loginMock })

    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'correct' } })
    fireEvent.click(screen.getByTestId('probe-login'))
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))

    fireEvent.click(screen.getByTestId('probe-lock'))
    expect(screen.getByTestId('locked')).toHaveTextContent('true')

    // Wrong password → stays locked.
    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByTestId('probe-unlock'))
    await waitFor(() => expect(loginMock).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('locked')).toHaveTextContent('true')

    // Correct password → unlocked.
    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'correct' } })
    fireEvent.click(screen.getByTestId('probe-unlock'))
    await waitFor(() => expect(screen.getByTestId('locked')).toHaveTextContent('false'))
  })

  it('LockScreen renders the lock prompt and unlocks via the form', async () => {
    const loginMock = vi.fn(async ({ password }: { password: string }) => {
      if (password === 'correct') {
        return { ok: true as const, user: USER, token: TOKEN }
      }
      return { ok: false as const, reason: 'invalid_credentials' as const }
    })
    mount(
      <>
        <LockScreen />
        <AuthProbe />
      </>,
      { login: loginMock }
    )

    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'correct' } })
    fireEvent.click(screen.getByTestId('probe-login'))
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))

    fireEvent.click(screen.getByTestId('probe-lock'))

    expect(screen.getByTestId('lock-screen')).toBeInTheDocument()
    expect(screen.getByTestId('lock-title')).toHaveTextContent('Session locked')

    await userEvent.type(screen.getByTestId('lock-password'), 'wrong')
    await userEvent.click(screen.getByTestId('lock-unlock'))
    expect(await screen.findByTestId('lock-error')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('lock-password'), { target: { value: 'correct' } })
    await userEvent.click(screen.getByTestId('lock-unlock'))
    await waitFor(() => expect(screen.getByTestId('locked')).toHaveTextContent('false'))
  })
})

describe('AuthContext — hardening (lock revocation, trust, first run)', () => {
  function mountWith(extra: Record<string, unknown>, children: ReactNode) {
    const api = { ...(buildFakeApi() as unknown as Record<string, unknown>), ...extra }
    const w = window as Window & { api?: ErpApi }
    w.api = api as unknown as ErpApi
    render(
      <LocaleProvider initialLocale="en">
        <AuthProvider>{children}</AuthProvider>
      </LocaleProvider>
    )
    return api as Record<string, ReturnType<typeof vi.fn>>
  }

  it('lock calls auth:lock with the token, drops the stored token, and unlock revokes the old token', async () => {
    let n = 0
    const login = vi.fn(async () => ({ ok: true as const, user: USER, token: `tok-${++n}` }))
    const api = mountWith(
      { login, lock: vi.fn(async () => ({ ok: true as const })) },
      <AuthProbe />
    )

    fireEvent.change(screen.getByTestId('probe-pw'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByTestId('probe-login'))
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))
    expect(window.localStorage.getItem('erp.session')).toBe('tok-1')

    fireEvent.click(screen.getByTestId('probe-lock'))
    expect(screen.getByTestId('locked')).toHaveTextContent('true')
    await waitFor(() => expect(api.lock).toHaveBeenCalledWith({ token: 'tok-1' }))
    // A reload while locked must not find a usable token.
    expect(window.localStorage.getItem('erp.session')).toBeNull()

    fireEvent.click(screen.getByTestId('probe-unlock'))
    await waitFor(() => expect(screen.getByTestId('locked')).toHaveTextContent('false'))
    expect(window.localStorage.getItem('erp.session')).toBe('tok-2')
    await waitFor(() => expect(api.logout).toHaveBeenCalledWith({ token: 'tok-1' }))
  })

  it('boot: validateSession throwing does NOT trust the stored role → anonymous', async () => {
    seedValidSession()
    mountWith(
      {
        validateSession: vi.fn(async () => {
          throw new Error('ipc down')
        }),
      },
      <AuthProbe />
    )
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('anonymous'))
    expect(window.localStorage.getItem('erp.session')).toBeNull()
  })

  it('an erp:session-lost event from the preload logs the renderer out', async () => {
    seedValidSession()
    mountWith({}, <AuthProbe />)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))

    act(() => {
      window.dispatchEvent(new CustomEvent('erp:session-lost'))
    })
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('anonymous'))
  })

  it('first run: needsSetup → setup screen → createInitialAdmin signs in', async () => {
    const createInitialAdmin = vi.fn(async () => ({
      ok: true as const,
      user: USER,
      token: 'tok-setup',
    }))
    mountWith(
      {
        needsSetup: vi.fn(async () => ({ ok: true as const, needsSetup: true })),
        createInitialAdmin,
      },
      <RouteProvider>
        <LoginPage />
        <AuthProbe />
      </RouteProvider>
    )
    expect(await screen.findByTestId('setup-page')).toBeInTheDocument()
    expect(screen.getByTestId('setup-progress')).toHaveTextContent('1')
    fireEvent.click(screen.getByTestId('setup-start'))
    fireEvent.change(screen.getByTestId('setup-username'), { target: { value: 'admin' } })

    // Client-side policy: too short is refused before any IPC.
    fireEvent.change(screen.getByTestId('setup-password'), { target: { value: 'short' } })
    fireEvent.change(screen.getByTestId('setup-confirm'), { target: { value: 'short' } })
    fireEvent.click(screen.getByTestId('setup-submit'))
    expect(await screen.findByTestId('setup-error')).toBeInTheDocument()
    expect(createInitialAdmin).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId('setup-password'), { target: { value: 'Str0ng-pass' } })
    fireEvent.change(screen.getByTestId('setup-confirm'), { target: { value: 'Str0ng-pass' } })
    fireEvent.click(screen.getByTestId('setup-submit'))
    await waitFor(() =>
      expect(createInitialAdmin).toHaveBeenCalledWith({
        username: 'admin',
        password: 'Str0ng-pass',
      })
    )
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('authenticated'))
    expect(window.localStorage.getItem('erp.session')).toBe('tok-setup')
    // The business step is still due, even after a restart.
    expect(window.localStorage.getItem('erp.setup.pending')).toBe('1')
  })
})
