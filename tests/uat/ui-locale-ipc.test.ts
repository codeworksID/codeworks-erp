/**
 * Post-merge UAT (plan post-merge-uat): the language the user picks is
 * saved through `app:setUiLocale` (public: the login screen has the
 * switch) so the next launch can set the native date pickers to match.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = { userData: '' }
const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>()

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => state.userData),
    isPackaged: false,
    quit: vi.fn(),
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  shell: { openPath: vi.fn(async () => '') },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn)
    }),
    listeners: vi.fn(() => []),
  },
  BrowserWindow: vi.fn(),
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}))

const { registerIpcHandlers } = await import('../../src/main/ipc/index')
const { applyMigrations, closeDb, getDb, initDb } = await import('../../src/main/db/connection')
const { _resetSessionRegistryForTests } = await import('../../src/main/auth/session-registry')
const { readUiLocale } = await import('../../src/main/ui-locale')

const APP_URL = 'app://erp/index.html'

async function call(channel: string, payload: unknown) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  const event = { sender: { id: 9, once: () => {} }, senderFrame: { url: APP_URL, parent: null } }
  return (await fn(event, payload)) as Record<string, unknown>
}

beforeEach(() => {
  state.userData = mkdtempSync(join(tmpdir(), 'erp-uat-locale-'))
  handlers.clear()
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  _resetSessionRegistryForTests()
  registerIpcHandlers({ isTrustedSenderUrl: (u) => u === APP_URL })
})

afterEach(() => {
  closeDb()
  rmSync(state.userData, { recursive: true, force: true })
})

describe('UAT: saving the UI language', () => {
  it('saves Indonesian or English without signing in, for the next launch', async () => {
    expect(await call('app:setUiLocale', { locale: 'en' })).toEqual({ ok: true })
    expect(readUiLocale(state.userData)).toBe('en')
    expect(await call('app:setUiLocale', { locale: 'id' })).toEqual({ ok: true })
    expect(readUiLocale(state.userData)).toBe('id')
    expect(JSON.parse(readFileSync(join(state.userData, 'ui-locale.json'), 'utf8'))).toEqual({
      locale: 'id',
    })
  })

  it('refuses any other value and writes nothing', async () => {
    for (const payload of [{ locale: 'ko' }, { locale: '' }, { locale: 1 }, {}]) {
      expect(await call('app:setUiLocale', payload)).toMatchObject({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(existsSync(join(state.userData, 'ui-locale.json'))).toBe(false)
  })
})
