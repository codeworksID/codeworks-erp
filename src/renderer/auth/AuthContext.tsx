/**
 * AuthContext — renderer-side auth state (plan todo 25).
 *
 * Single source of truth for the signed-in user, the session token,
 * and the 15-minute inactivity lock. Wraps the renderer once (inside
 * `App.tsx`) so the AppShell + LoginPage + LockScreen all read the
 * same state.
 *
 * Session persistence (localStorage):
 *   - `erp.session`        — raw session token (main hashes it; only the
 *                            sha256 digest is stored in the DB).
 *   - `erp.sessionUser`    — JSON of `{ id, username, role }`.
 *   - `erp.sessionExpiresAt` — unix epoch milliseconds, now + 12h.
 *
 * Lock: after 15 minutes with no mousemove/keydown/mousedown, the UI
 * calls `auth:lock`: main unbinds the session and revokes the token, the
 * stored token is dropped, and the lock screen overlays the shell. Unlock
 * is a full re-login of the same user (new token; the old one is revoked
 * again for good measure). A reload while locked lands on the login page.
 *
 * Single-user mode (`auth:getMode`): when the install has exactly one
 * active account and it is an admin, boot signs it in through
 * `auth:autoLogin` (main re-checks) instead of showing the login page,
 * and the idle lock is off — a restart would sign straight back in, so
 * the lock would protect nothing. A logout still shows the login page.
 *
 * Trust: the stored user/role is never trusted on its own — boot always
 * re-validates the token with main (which also re-binds the main-side
 * session), and ANY failure (invalid, expired, IPC error) logs out. Main
 * signals a lost session on any call via the `erp:session-lost` DOM event
 * (dispatched by the preload); we drop the renderer session then too.
 */

import type { User } from '@shared/ipc'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

export type AuthUser = User

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous'

export type LoginFailureReason = 'invalid_credentials' | 'throttled'

export type LoginResult =
  | { ok: true }
  | { ok: false; reason: LoginFailureReason; retryAfterSeconds?: number }

export type CreateInitialAdminResult =
  | { ok: true }
  | {
      ok: false
      reason: 'already_initialized' | 'weak_password' | 'invalid_username'
      detail?: string
    }

export interface AuthMode {
  /** Exactly one active account (the Users menu is hidden then). */
  singleUser: boolean
  /** Admin preference for auto sign-in (on unless turned off). */
  autoLoginEnabled: boolean
  /** Auto sign-in applies right now. */
  autoLogin: boolean
}

export interface AuthContextValue {
  user: AuthUser | null
  status: AuthStatus
  isLocked: boolean
  /** Single-user mode state; null until loaded (or when main lacks it). */
  mode: AuthMode | null
  /** Re-read the mode (after users are added / deactivated, or the preference changes). */
  refreshMode: () => Promise<void>
  login: (username: string, password: string) => Promise<LoginResult>
  /** First-run only: create the first admin and sign in. */
  createInitialAdmin: (username: string, password: string) => Promise<CreateInitialAdminResult>
  /** True after first-run admin creation until the Region step is applied. */
  setupRegionPending: boolean
  /** The new owner's recovery code, held only until setup has shown it. */
  setupRecoveryCode: string | null
  clearSetupRecoveryCode: () => void
  /** Finish the first-run Region step and enter the app shell. */
  finishRegionSetup: () => void
  logout: () => Promise<void>
  lock: () => void
  unlock: (password: string) => Promise<boolean>
}

/** Must match the preload's dispatched event name. */
export const SESSION_LOST_EVENT = 'erp:session-lost'

const TOKEN_KEY = 'erp.session'
const USER_KEY = 'erp.sessionUser'
const EXPIRES_AT_KEY = 'erp.sessionExpiresAt'

const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const INACTIVITY_LOCK_MS = 15 * 60 * 1000

const AuthContext = createContext<AuthContextValue | null>(null)

function readStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

function readStoredUser(): AuthUser | null {
  try {
    const raw = window.localStorage.getItem(USER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { username?: unknown }).username === 'string' &&
      typeof (parsed as { id?: unknown }).id === 'string' &&
      ((parsed as { role?: unknown }).role === 'admin' ||
        (parsed as { role?: unknown }).role === 'user')
    ) {
      return parsed as AuthUser
    }
    return null
  } catch {
    return null
  }
}

function readStoredExpiresAt(): number | null {
  try {
    const raw = window.localStorage.getItem(EXPIRES_AT_KEY)
    if (!raw) return null
    const value = Number(raw)
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

function clearSessionStorage(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY)
    window.localStorage.removeItem(USER_KEY)
    window.localStorage.removeItem(EXPIRES_AT_KEY)
  } catch {
    // Storage may be unavailable; nothing else to clean up.
  }
}

/** Single-user mode from main; null when unavailable (older main / tests). */
async function fetchAuthMode(): Promise<AuthMode | null> {
  try {
    if (typeof window.api?.getAuthMode !== 'function') return null
    const res = await window.api.getAuthMode({})
    return res?.ok
      ? {
          singleUser: res.singleUser,
          autoLoginEnabled: res.autoLoginEnabled,
          autoLogin: res.autoLogin,
        }
      : null
  } catch {
    return null
  }
}

/** First-run setup has an account but no business yet; survives a restart. */
const SETUP_PENDING_KEY = 'erp.setup.pending'

function readSetupPending(): boolean {
  try {
    return window.localStorage.getItem(SETUP_PENDING_KEY) === '1'
  } catch {
    return false
  }
}

function writeSetupPending(pending: boolean): void {
  try {
    if (pending) window.localStorage.setItem(SETUP_PENDING_KEY, '1')
    else window.localStorage.removeItem(SETUP_PENDING_KEY)
  } catch {
    // Without storage the step still shows until the app closes.
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [isLocked, setIsLocked] = useState(false)
  const [mode, setMode] = useState<AuthMode | null>(null)
  const [setupRegionPending, setSetupRegionPending] = useState(readSetupPending)
  const [setupRecoveryCode, setSetupRecoveryCode] = useState<string | null>(null)
  const tokenRef = useRef<string | null>(null)
  const lastActivityRef = useRef<number>(Date.now())
  /** Token that was active when the lock engaged (revoked on unlock). */
  const lockedTokenRef = useRef<string | null>(null)
  const lockedRef = useRef(false)
  const statusRef = useRef<AuthStatus>('loading')
  statusRef.current = status

  const adoptSession = useCallback((token: string, nextUser: AuthUser, expiresAt?: number) => {
    tokenRef.current = token
    setUser(nextUser)
    setIsLocked(false)
    lastActivityRef.current = Date.now()
    setStatus('authenticated')

    try {
      window.localStorage.setItem(TOKEN_KEY, token)
      window.localStorage.setItem(USER_KEY, JSON.stringify(nextUser))
      window.localStorage.setItem(
        EXPIRES_AT_KEY,
        String(expiresAt !== undefined ? expiresAt * 1000 : Date.now() + SESSION_TTL_MS)
      )
    } catch {
      // Storage write failure degrades to an in-memory session.
    }
  }, [])

  // Boot: restore the persisted session, or clear it if expired.
  useEffect(() => {
    let cancelled = false

    const boot = async () => {
      const token = readStoredToken()
      const storedUser = readStoredUser()
      const expiresAt = readStoredExpiresAt()
      const currentMode = await fetchAuthMode()
      if (!cancelled) setMode(currentMode)

      // No usable session: single-user installs sign straight in.
      const signInOrAnonymous = async () => {
        if (currentMode?.autoLogin) {
          try {
            const res = await window.api.autoLogin({})
            if (res.ok) {
              if (!cancelled) adoptSession(res.token, res.user, res.expiresAt)
              return
            }
          } catch {
            // Fall through to the login page.
          }
        }
        if (!cancelled) setStatus('anonymous')
      }

      if (!token || !storedUser || expiresAt === null || expiresAt < Date.now()) {
        clearSessionStorage()
        await signInOrAnonymous()
        return
      }

      try {
        const result = await window.api.validateSession({ token })
        if (!cancelled) {
          if (result.ok) {
            // Role comes from main, never from the stored copy.
            tokenRef.current = token
            setUser(result.user)
            setStatus('authenticated')
          } else {
            clearSessionStorage()
            await signInOrAnonymous()
          }
        }
      } catch {
        // Main unreachable / IPC threw — do NOT trust the stored user or
        // role; fall back to the login screen.
        if (!cancelled) {
          clearSessionStorage()
          setStatus('anonymous')
        }
      }
    }

    void boot()
    return () => {
      cancelled = true
    }
  }, [adoptSession])

  const refreshMode = useCallback(async () => {
    setMode(await fetchAuthMode())
  }, [])

  // Signing in can change the mode (first-run setup creates the only
  // account), so re-read it whenever a session starts.
  useEffect(() => {
    if (status === 'authenticated') void refreshMode()
  }, [status, refreshMode])

  const autoLoginMode = mode?.autoLogin === true

  // Inactivity lock: reset a 15-minute timer on any user input. The
  // throttled handler keeps mousemove storms cheap; the interval fires
  // once a second and flips `isLocked` when the gap exceeds the limit.
  useEffect(() => {
    if (status !== 'authenticated' || isLocked || autoLoginMode) return

    const onActivity = () => {
      lastActivityRef.current = Date.now()
    }
    const events: Array<keyof WindowEventMap> = ['mousemove', 'keydown', 'mousedown']
    for (const event of events) {
      window.addEventListener(event, onActivity, { passive: true })
    }

    const timer = window.setInterval(() => {
      if (Date.now() - lastActivityRef.current >= INACTIVITY_LOCK_MS) {
        lockRef.current()
      }
    }, 1000)

    return () => {
      for (const event of events) {
        window.removeEventListener(event, onActivity)
      }
      window.clearInterval(timer)
    }
  }, [status, isLocked, autoLoginMode])

  const login = useCallback(
    async (username: string, password: string): Promise<LoginResult> => {
      const result = await window.api.login({ username, password })
      if (!result.ok) {
        return {
          ok: false,
          reason: result.reason,
          ...(result.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: result.retryAfterSeconds }
            : {}),
        }
      }
      adoptSession(result.token, result.user, result.expiresAt)
      return { ok: true }
    },
    [adoptSession]
  )

  const createInitialAdmin = useCallback(
    async (username: string, password: string): Promise<CreateInitialAdminResult> => {
      const result = await window.api.createInitialAdmin({ username, password })
      if (!result.ok) {
        return {
          ok: false,
          reason: result.reason,
          ...(result.detail !== undefined ? { detail: result.detail } : {}),
        }
      }
      // Made here, while the password is at hand. Without it setup goes on:
      // the Users page offers a code as well.
      try {
        const recovery = await window.api.createRecoveryCode({ password })
        if (recovery.ok) setSetupRecoveryCode(recovery.code)
      } catch {
        // Older main / tests without the channel.
      }
      adoptSession(result.token, result.user, result.expiresAt)
      setSetupRegionPending(true)
      writeSetupPending(true)
      return { ok: true }
    },
    [adoptSession]
  )

  const clearSetupRecoveryCode = useCallback(() => setSetupRecoveryCode(null), [])

  const finishRegionSetup = useCallback(() => {
    setSetupRegionPending(false)
    writeSetupPending(false)
  }, [])

  const logout = useCallback(async () => {
    const token = tokenRef.current ?? lockedTokenRef.current
    tokenRef.current = null
    lockedTokenRef.current = null
    lockedRef.current = false
    setUser(null)
    setIsLocked(false)
    setStatus('anonymous')
    setSetupRegionPending(readSetupPending())
    setSetupRecoveryCode(null)
    clearSessionStorage()
    if (token) {
      try {
        await window.api.logout({ token })
      } catch {
        // Best-effort revoke; local state is already cleared.
      }
    }
  }, [])

  const lock = useCallback(() => {
    if (lockedRef.current) return
    lockedRef.current = true
    const token = tokenRef.current
    tokenRef.current = null
    lockedTokenRef.current = token
    setIsLocked(true)
    // Drop the stored token: a reload while locked must land on login.
    clearSessionStorage()
    // Main unbinds the session and revokes the token.
    void Promise.resolve()
      .then(() => window.api.lock(token ? { token } : {}))
      .catch(() => {})
  }, [])

  const lockRef = useRef(lock)
  lockRef.current = lock

  const unlock = useCallback(
    async (password: string): Promise<boolean> => {
      const current = user
      if (!current) return false
      const result = await window.api.login({ username: current.username, password })
      if (!result.ok) return false

      // A different account cannot take over a locked session.
      if (result.user.id !== current.id) {
        void Promise.resolve()
          .then(() => window.api.logout({ token: result.token }))
          .catch(() => {})
        return false
      }

      const oldToken = lockedTokenRef.current
      lockedTokenRef.current = null
      lockedRef.current = false
      if (oldToken) {
        // Already revoked by auth:lock; revoke again so unlock never
        // leaves the pre-lock token usable.
        void Promise.resolve()
          .then(() => window.api.logout({ token: oldToken }))
          .catch(() => {})
      }
      adoptSession(result.token, result.user, result.expiresAt)
      return true
    },
    [user, adoptSession]
  )

  // Main reports the session is gone (expired / revoked): drop ours too.
  useEffect(() => {
    const onLost = () => {
      if (statusRef.current !== 'authenticated' || lockedRef.current) return
      tokenRef.current = null
      setUser(null)
      setIsLocked(false)
      setStatus('anonymous')
      clearSessionStorage()
    }
    window.addEventListener(SESSION_LOST_EVENT, onLost)
    return () => window.removeEventListener(SESSION_LOST_EVENT, onLost)
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      status,
      isLocked,
      mode,
      refreshMode,
      login,
      createInitialAdmin,
      setupRegionPending,
      setupRecoveryCode,
      clearSetupRecoveryCode,
      finishRegionSetup,
      logout,
      lock,
      unlock,
    }),
    [
      user,
      status,
      isLocked,
      mode,
      refreshMode,
      login,
      createInitialAdmin,
      setupRegionPending,
      setupRecoveryCode,
      clearSetupRecoveryCode,
      finishRegionSetup,
      logout,
      lock,
      unlock,
    ]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

/** Like `useAuth`, but returns null outside an `<AuthProvider>`. */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext)
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}
