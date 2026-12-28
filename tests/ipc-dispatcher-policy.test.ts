/**
 * IPC dispatcher authorization tests (security remediation, agent A).
 *
 * Drives the REAL `registerIpcHandlers()` with a mocked `ipcMain` that
 * captures every handler, against a real `:memory:` DB:
 *   - unauthenticated calls to non-public channels are rejected,
 *   - public channels work without a session,
 *   - user vs admin policy (backup/restore/audit/import:run …),
 *   - the actor is derived from the main-side session and propagated
 *     (settings `updated_by_user_id`), never from the payload,
 *   - untrusted sender frames are rejected,
 *   - logout / lock / webContents destroy unbind the session,
 *   - validateSession re-binds after a reload; first-run admin channels.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>()

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/erp-dispatcher-test'),
    isPackaged: false,
    quit: vi.fn(),
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn)
    }),
    listeners: vi.fn(() => []),
  },
  BrowserWindow: vi.fn(),
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}))

const { registerIpcHandlers } = await import('../src/main/ipc/index')
const { applyMigrations, closeDb, getDb, initDb } = await import('../src/main/db/connection')
const { ARGON2_PRODUCTION, createUser } = await import('../src/main/auth/service')
const { _resetSessionRegistryForTests } = await import('../src/main/auth/session-registry')
const { policyFor } = await import('../src/main/auth/ipc-policy')
const { flushSync } = await import('../src/main/audit/writer')

const FAST = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }
const APP_URL = 'app://erp/index.html'

interface FakeSender {
  id: number
  destroyedListeners: Array<() => void>
  once: (event: string, cb: () => void) => void
}

function makeEvent(id: number, url = APP_URL, parent: unknown = null) {
  const sender: FakeSender = {
    id,
    destroyedListeners: [],
    once(event, cb) {
      if (event === 'destroyed') this.destroyedListeners.push(cb)
    },
  }
  return { sender, senderFrame: { url, parent } }
}

async function call(channel: string, payload: unknown, event = makeEvent(1)) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return (await fn(event, payload)) as Record<string, unknown>
}

beforeEach(async () => {
  handlers.clear()
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  _resetSessionRegistryForTests()
  registerIpcHandlers({
    isTrustedSenderUrl: (url) => url === APP_URL,
  })
  await createUser({ username: 'root', password: 'root-pass-1', role: 'admin' }, FAST)
  await createUser({ username: 'staff', password: 'staff-pass-1', role: 'user' }, FAST)
})

afterEach(() => {
  try {
    flushSync()
  } catch {
    // DB may already be closed.
  }
  closeDb()
})

async function loginAs(username: string, password: string, event = makeEvent(1)) {
  const res = await call('auth:login', { username, password }, event)
  expect(res.ok).toBe(true)
  return { event, token: res.token as string, user: res.user as { id: string } }
}

describe('channel policy table', () => {
  it('classifies channels deliberately and fails closed for unknown ones', () => {
    expect(policyFor('auth:login')).toBe('public')
    expect(policyFor('auth:createInitialAdmin')).toBe('public')
    expect(policyFor('backup:createNow')).toBe('admin')
    expect(policyFor('restore:request')).toBe('admin')
    expect(policyFor('trash:restore')).toBe('admin')
    expect(policyFor('import:run')).toBe('admin')
    expect(policyFor('sequences:update')).toBe('admin')
    expect(policyFor('accounting:closePeriod')).toBe('admin')
    expect(policyFor('backup:somethingNew')).toBe('admin')
    expect(policyFor('sales:listInvoices')).toBe('authenticated')
    expect(policyFor('totally:unknown')).toBe('authenticated')
  })
})

describe('dispatcher — authentication', () => {
  it('rejects an unauthenticated call to an authenticated channel', async () => {
    const res = await call('settings:get', {})
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED', reason: 'UNAUTHENTICATED' })
    const res2 = await call('masters:listCustomers', {})
    expect(res2.code).toBe('UNAUTHENTICATED')
  })

  it('public channels work without a session', async () => {
    const res = await call('app:healthcheck', { requestId: 'r1' })
    expect(res.ok).toBe(true)
    const setup = await call('auth:needsSetup', {})
    expect(setup).toMatchObject({ ok: true, needsSetup: false })
  })

  it('login binds the session to the sender; another webContents stays unauthenticated', async () => {
    await loginAs('staff', 'staff-pass-1', makeEvent(1))
    expect((await call('settings:get', {}, makeEvent(1))).ok).toBe(true)
    expect((await call('settings:get', {}, makeEvent(2))).code).toBe('UNAUTHENTICATED')
  })

  it('rejects calls from an untrusted frame URL or a sub-frame', async () => {
    const { event } = await loginAs('root', 'root-pass-1')
    const evil = makeEvent(event.sender.id, 'https://evil.example/')
    expect((await call('settings:get', {}, evil)).code).toBe('FORBIDDEN')
    const sub = makeEvent(event.sender.id, APP_URL, { url: APP_URL })
    expect((await call('settings:get', {}, sub)).code).toBe('FORBIDDEN')
    // Public channels are also refused for untrusted senders.
    expect((await call('auth:login', { username: 'root', password: 'x' }, evil)).code).toBe(
      'FORBIDDEN'
    )
  })

  it('logout and lock unbind the session; the revoked token cannot re-bind', async () => {
    const a = await loginAs('staff', 'staff-pass-1', makeEvent(1))
    await call('auth:logout', { token: a.token }, a.event)
    expect((await call('settings:get', {}, a.event)).code).toBe('UNAUTHENTICATED')

    const b = await loginAs('staff', 'staff-pass-1', makeEvent(1))
    await call('auth:lock', { token: b.token }, b.event)
    expect((await call('settings:get', {}, b.event)).code).toBe('UNAUTHENTICATED')
    const rebind = await call('auth:validateSession', { token: b.token }, b.event)
    expect(rebind.ok).toBe(false)
    expect((await call('settings:get', {}, b.event)).code).toBe('UNAUTHENTICATED')
  })

  it('unlock keeps the new session when the pre-lock token is revoked afterwards', async () => {
    // Renderer unlock: lock, sign in again on the same window, then revoke
    // the pre-lock token. Only the old token's binding may go.
    const before = await loginAs('staff', 'staff-pass-1', makeEvent(1))
    await call('auth:lock', { token: before.token }, before.event)
    const after = await loginAs('staff', 'staff-pass-1', makeEvent(1))
    await call('auth:logout', { token: before.token }, after.event)
    expect((await call('settings:get', {}, after.event)).ok).toBe(true)
    // Revoking the current token still signs out.
    await call('auth:logout', { token: after.token }, after.event)
    expect((await call('settings:get', {}, after.event)).code).toBe('UNAUTHENTICATED')
  })

  it('validateSession re-binds a valid token after a reload', async () => {
    const { token } = await loginAs('staff', 'staff-pass-1', makeEvent(1))
    _resetSessionRegistryForTests() // simulate a main-side unbind / reload
    expect((await call('settings:get', {}, makeEvent(1))).code).toBe('UNAUTHENTICATED')
    const res = await call('auth:validateSession', { token }, makeEvent(1))
    expect(res.ok).toBe(true)
    expect((await call('settings:get', {}, makeEvent(1))).ok).toBe(true)
  })

  it('a destroyed webContents loses its session', async () => {
    const event = makeEvent(7)
    await loginAs('staff', 'staff-pass-1', event)
    await call('settings:get', {}, event)
    for (const cb of event.sender.destroyedListeners) cb()
    expect((await call('settings:get', {}, makeEvent(7))).code).toBe('UNAUTHENTICATED')
  })
})

describe('dispatcher — user vs admin', () => {
  it('a regular user is FORBIDDEN on admin channels', async () => {
    const { event } = await loginAs('staff', 'staff-pass-1')
    for (const [channel, payload] of [
      ['backup:list', {}],
      ['backup:createNow', {}],
      ['restore:request', { snapshotName: 'erp-20260101-000000.zip' }],
      ['audit:entities', { sessionToken: 'x' }],
      ['trash:list', {}],
      ['support:generateBundle', {}],
      ['import:run', { fileToken: 'imp_x', entity: 'customer', fileFormat: 'csv', mapping: {} }],
    ] as const) {
      const res = await call(channel, payload, event)
      expect(res, channel).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    }
  })

  it('an admin passes the policy on admin channels', async () => {
    const { event } = await loginAs('root', 'root-pass-1')
    const res = await call('restore:request', { snapshotName: '../../etc/passwd.zip' }, event)
    // Reached the handler (policy passed) → path containment rejected it.
    expect(res).toMatchObject({ ok: false, reason: 'invalid snapshot name' })
    const run = await call(
      'import:run',
      { fileToken: 'imp_unknown', entity: 'customer', fileFormat: 'csv', mapping: {} },
      event
    )
    expect(run).toMatchObject({ ok: false, code: 'IMPORT_FILE_READ_ERROR' })
  })
})

describe('dispatcher — actor propagation + settings allow-list', () => {
  it('settings:set records the SESSION user, ignoring a payload actorUserId', async () => {
    const { event, user } = await loginAs('staff', 'staff-pass-1')
    const res = await call(
      'settings:set',
      { key: 'display_currency', value: 'USD', actorUserId: 'spoofed-admin' },
      event
    )
    expect(res).toMatchObject({ ok: true })
    const row = getDb()
      .prepare('SELECT value, updated_by_user_id AS by FROM settings WHERE key = ?')
      .get('display_currency') as { value: string; by: string }
    expect(row).toEqual({ value: 'USD', by: user.id })
  })

  it('unknown keys are rejected; admin keys need an admin; values are validated', async () => {
    const staff = await loginAs('staff', 'staff-pass-1', makeEvent(1))
    expect(await call('settings:set', { key: 'evil_key', value: '1' }, staff.event)).toMatchObject({
      ok: false,
      reason: 'UNKNOWN_KEY',
    })
    expect(
      await call('settings:set', { key: 'sequence.invoice.next', value: '5' }, staff.event)
    ).toMatchObject({ ok: false, reason: 'FORBIDDEN' })
    expect(
      await call('settings:set', { key: 'doc_template_config', value: '{}' }, staff.event)
    ).toMatchObject({ ok: false, reason: 'FORBIDDEN' })
    expect(
      await call('settings:set', { key: 'display_currency', value: 'usd!' }, staff.event)
    ).toMatchObject({ ok: false, reason: 'INVALID_VALUE' })

    const admin = await loginAs('root', 'root-pass-1', makeEvent(2))
    expect(
      await call('settings:set', { key: 'sequence.invoice.next', value: '5' }, admin.event)
    ).toMatchObject({ ok: true })
  })

  it('audit rows written inside a handler carry the session actor', async () => {
    const { event, user } = await loginAs('root', 'root-pass-1')
    await call('settings:set', { key: 'locale', value: 'en' }, event)
    flushSync()
    const row = getDb()
      .prepare("SELECT actor_user_id AS actor FROM audit_log WHERE entity = 'settings'")
      .get() as { actor: string }
    expect(row.actor).toBe(user.id)
  })
})

describe('dispatcher — sign-in + first run', () => {
  it('signing in needs only valid credentials', async () => {
    expect((await call('settings:get', {})).code).toBe('UNAUTHENTICATED')
    const res = await call('auth:login', { username: 'root', password: 'root-pass-1' })
    expect(res).toMatchObject({ ok: true })
    expect((await call('settings:get', {})).ok).toBe(true)
  })

  it('createInitialAdmin is refused once users exist', async () => {
    const res = await call('auth:createInitialAdmin', {
      username: 'second',
      password: 'Another-pass-9',
    })
    expect(res).toMatchObject({ ok: false, reason: 'already_initialized' })
  })

  it('createInitialAdmin on an empty install creates an admin and binds the session', async () => {
    getDb().prepare('DELETE FROM users').run()
    expect(await call('auth:needsSetup', {})).toMatchObject({ needsSetup: true })
    const weak = await call('auth:createInitialAdmin', { username: 'owner', password: 'aaaaaaaa' })
    expect(weak).toMatchObject({ ok: false, reason: 'weak_password' })

    const event = makeEvent(3)
    const res = await call(
      'auth:createInitialAdmin',
      { username: 'owner', password: 'Owner-pass-1' },
      event
    )
    expect(res).toMatchObject({ ok: true, user: { username: 'owner', role: 'admin' } })
    // Admin session is bound to the calling webContents.
    expect((await call('backup:list', {}, event)).code).not.toBe('FORBIDDEN')
    expect(await call('auth:needsSetup', {})).toMatchObject({ needsSetup: false })
  })
})
