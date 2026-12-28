/**
 * Auth IPC handlers — the real authentication path (plan todo 9, wired
 * for the todo 25 renderer in Wave 4).
 *
 * Success carries the SHARED `auth:login` response shape (`{ ok: true,
 * user, token, expiresAt }`); invalid credentials and throttle lockouts
 * are structured errors. `auth:validateSession`,
 * `auth:logout` and `auth:lock` round out the session lifecycle;
 * `auth:needsSetup` / `auth:createInitialAdmin` drive first-run setup.
 *
 * Binding the session to the calling webContents (the main-side session
 * registry) happens in the dispatcher (`src/main/ipc/index.ts`), which
 * owns `event.sender`. This module stays Electron-free so it can be
 * unit-tested against a real `:memory:` DB.
 */
import {
  authenticate,
  autoLogin,
  createInitialAdmin,
  getAuthMode,
  type HashOptions,
  logout,
  needsInitialSetup,
  validateSession,
} from '../auth/service'

type IpcUser = { id: string; username: string; role: 'admin' | 'user' }

export type AuthLoginResponse =
  | { ok: true; user: IpcUser; token: string; expiresAt: number }
  | {
      ok: false
      reason: 'invalid_credentials' | 'throttled'
      retryAfterSeconds?: number | undefined
    }

export async function handleAuthLogin(payload: {
  username: string
  password: string
}): Promise<AuthLoginResponse> {
  const result = await authenticate({ username: payload.username, password: payload.password })

  if (!result.ok) {
    if (result.reason === 'throttled') {
      return {
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: result.retryAfterSeconds,
      }
    }
    return { ok: false, reason: 'invalid_credentials' }
  }

  return { ok: true, user: result.user, token: result.token, expiresAt: result.expiresAt }
}

export type AuthValidateSessionResponse =
  | { ok: true; user: IpcUser; expiresAt: number }
  | { ok: false }

export async function handleAuthValidateSession(payload: {
  token: string
}): Promise<AuthValidateSessionResponse> {
  const result = await validateSession(payload.token)
  if (!result.ok) return { ok: false }
  return { ok: true, user: result.user, expiresAt: result.expiresAt }
}

export type AuthLogoutResponse = { ok: true }

export async function handleAuthLogout(payload: { token: string }): Promise<AuthLogoutResponse> {
  await logout(payload.token)
  return { ok: true }
}

/**
 * `auth:lock` — idle lock. The token is revoked right away so the lock
 * can only be lifted by a full re-login (a renderer reload cannot re-bind
 * it through `auth:validateSession`).
 */
export async function handleAuthLock(payload: { token?: string | undefined }): Promise<{
  ok: true
}> {
  if (payload.token) await logout(payload.token, 'lock')
  return { ok: true }
}

export function handleAuthGetMode(): {
  ok: true
  singleUser: boolean
  autoLoginEnabled: boolean
  autoLogin: boolean
} {
  return { ok: true, ...getAuthMode() }
}

export type AuthAutoLoginResponse =
  | { ok: true; user: IpcUser; token: string; expiresAt: number }
  | { ok: false; reason: 'unavailable' }

/** `auth:autoLogin` — single-user mode sign-in. */
export async function handleAuthAutoLogin(): Promise<AuthAutoLoginResponse> {
  const result = await autoLogin()
  if (!result.ok) return { ok: false, reason: 'unavailable' }
  return { ok: true, user: result.user, token: result.token, expiresAt: result.expiresAt }
}

export function handleAuthNeedsSetup(): { ok: true; needsSetup: boolean } {
  return { ok: true, needsSetup: needsInitialSetup() }
}

export type AuthCreateInitialAdminResponse =
  | { ok: true; user: IpcUser; token: string; expiresAt: number }
  | {
      ok: false
      reason: 'already_initialized' | 'weak_password' | 'invalid_username'
      detail?: string | undefined
    }

export async function handleAuthCreateInitialAdmin(
  payload: { username: string; password: string },
  deps: { hashOptions?: HashOptions } = {}
): Promise<AuthCreateInitialAdminResponse> {
  if (!needsInitialSetup()) return { ok: false, reason: 'already_initialized' }
  const result = await createInitialAdmin(payload, deps.hashOptions)
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason,
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
    }
  }
  return { ok: true, user: result.user, token: result.token, expiresAt: result.expiresAt }
}
