/**
 * `window.api` on Tauri — the renderer bridge that replaces the Electron
 * preload when the app runs inside a Tauri window.
 *
 * The React code calls `window.api.<method>(request)` and must not notice
 * which shell it runs in. So this test loads the real Electron preload
 * (with a fake `electron`) and checks that the Tauri bridge sends the
 * same channel and the same payload for every one of its methods,
 * through the single Tauri command `ipc_invoke`.
 *
 * Covered:
 *   - same method names as the preload (175 methods + `call`);
 *   - same channel and payload per method, with and without an argument;
 *   - the backend's answer is returned untouched;
 *   - `call` only accepts module channels;
 *   - an UNAUTHENTICATED answer fires the `erp:session-lost` DOM event;
 *   - `installTauriApi` only installs inside Tauri and never overwrites
 *     an existing `window.api`.
 */
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  exposed: {} as Record<string, unknown>,
  electronCalls: [] as Array<[string, unknown]>,
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => {
      state.exposed[key] = value
    },
  },
  ipcRenderer: {
    invoke: async (channel: string, args: unknown) => {
      state.electronCalls.push([channel, args])
      return { ok: true }
    },
  },
}))

await import('../src/preload/index')
const { createTauriApi, installTauriApi } = await import('../src/renderer/src/tauri-api')

type AnyApi = Record<string, (...args: unknown[]) => Promise<unknown>>

const electronApi = state.exposed.api as AnyApi
const REQUEST = { probe: 'x', n: 1 }

let tauriCalls: Array<[string, unknown]> = []
let tauriReply: unknown = { ok: true }

function useTauri(): void {
  mockIPC((cmd, args) => {
    tauriCalls.push([cmd, args])
    return tauriReply
  })
}

function leaveTauri(): void {
  clearMocks()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
}

beforeEach(() => {
  tauriCalls = []
  tauriReply = { ok: true }
  state.electronCalls.length = 0
  useTauri()
})

afterEach(() => {
  leaveTauri()
  delete (window as unknown as Record<string, unknown>).api
})

describe('Tauri window.api bridge', () => {
  it('has exactly the methods of the Electron preload', () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    const names = Object.keys(electronApi).sort()
    expect(names.length).toBe(176)
    expect(Object.keys(tauriApi).sort()).toEqual(names)
    for (const name of names) expect(typeof tauriApi[name], name).toBe('function')
  })

  it('sends the same channel and payload as the preload for every method', async () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    const methods = Object.keys(electronApi).filter((name) => name !== 'call')
    expect(methods.length).toBe(175)
    for (const name of methods) {
      state.electronCalls.length = 0
      tauriCalls = []
      await (electronApi[name] as (r: unknown) => Promise<unknown>)(REQUEST)
      await (tauriApi[name] as (r: unknown) => Promise<unknown>)(REQUEST)
      expect(state.electronCalls.length, name).toBe(1)
      const [channel, payload] = state.electronCalls[0] as [string, unknown]
      expect(tauriCalls, name).toEqual([['ipc_invoke', { channel, payload }]])
    }
  })

  it('sends the same default payload as the preload when a method is called without an argument', async () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    const methods = Object.keys(electronApi).filter((name) => name !== 'call')
    for (const name of methods) {
      state.electronCalls.length = 0
      tauriCalls = []
      await (electronApi[name] as () => Promise<unknown>)()
      await (tauriApi[name] as () => Promise<unknown>)()
      const [channel, payload] = state.electronCalls[0] as [string, unknown]
      expect(tauriCalls.length, name).toBe(1)
      const [cmd, args] = tauriCalls[0] as [string, { channel: string; payload?: unknown }]
      expect(cmd, name).toBe('ipc_invoke')
      expect(args.channel, name).toBe(channel)
      expect(args.payload ?? null, name).toEqual(payload ?? null)
    }
  })

  it('covers every core channel exactly once', async () => {
    const { ipcChannels } = await import('../src/shared/ipc')
    const { isModuleChannelName } = await import('../src/shared/ipc-modules/prefixes')
    const tauriApi = createTauriApi() as unknown as AnyApi
    for (const name of Object.keys(tauriApi).filter((n) => n !== 'call')) {
      await (tauriApi[name] as (r: unknown) => Promise<unknown>)(REQUEST)
    }
    const sent = tauriCalls.map(([, args]) => (args as { channel: string }).channel).sort()
    const core = Object.keys(ipcChannels)
      .filter((c) => !isModuleChannelName(c))
      .sort()
    expect(core.length).toBe(175)
    expect(sent).toEqual(core)
  })

  it('returns the backend answer untouched', async () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    tauriReply = { ok: false, code: 'USERS_NOT_FOUND', message: 'user_not_found: x' }
    const res = await (tauriApi.login as (r: unknown) => Promise<unknown>)({
      username: 'a',
      password: 'b',
    })
    expect(res).toEqual({ ok: false, code: 'USERS_NOT_FOUND', message: 'user_not_found: x' })
  })

  it('`call` forwards a module channel and rejects any other channel', async () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    const call = tauriApi.call as (channel: string, request: unknown) => Promise<unknown>
    await call('bank:autoMatch', REQUEST)
    await call('payroll:listRuns', { year: 2026 })
    expect(tauriCalls).toEqual([
      ['ipc_invoke', { channel: 'bank:autoMatch', payload: REQUEST }],
      ['ipc_invoke', { channel: 'payroll:listRuns', payload: { year: 2026 } }],
    ])
    await expect(call('auth:login', REQUEST)).rejects.toThrow('Not a module channel: auth:login')
    await expect(call('users:list', {})).rejects.toThrow('Not a module channel: users:list')
    expect(tauriCalls.length).toBe(2)
  })

  it('fires erp:session-lost when the backend answers UNAUTHENTICATED, and only then', async () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    const listener = vi.fn()
    window.addEventListener('erp:session-lost', listener)
    try {
      tauriReply = { ok: false, code: 'FORBIDDEN', reason: 'FORBIDDEN', message: 'no' }
      await (tauriApi.listUsers as (r: unknown) => Promise<unknown>)({})
      tauriReply = { ok: true, users: [] }
      await (tauriApi.listUsers as (r: unknown) => Promise<unknown>)({})
      expect(listener).not.toHaveBeenCalled()

      tauriReply = { ok: false, code: 'UNAUTHENTICATED', reason: 'UNAUTHENTICATED', message: 'x' }
      const res = await (tauriApi.listUsers as (r: unknown) => Promise<unknown>)({})
      expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
      expect(listener).toHaveBeenCalledTimes(1)

      await (tauriApi.call as (c: string, r: unknown) => Promise<unknown>)('bank:autoMatch', {})
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('erp:session-lost', listener)
    }
  })

  it('lets a failed Tauri call reject (no swallowed errors)', async () => {
    clearMocks()
    mockIPC(() => {
      throw new Error('backend crashed')
    })
    const tauriApi = createTauriApi() as unknown as AnyApi
    await expect((tauriApi.listUsers as (r: unknown) => Promise<unknown>)({})).rejects.toThrow(
      'backend crashed'
    )
  })
})

describe('installTauriApi', () => {
  it('installs window.api inside a Tauri window', async () => {
    expect((window as unknown as { api?: unknown }).api).toBeUndefined()
    expect(installTauriApi()).toBe(true)
    const api = (window as unknown as { api: AnyApi }).api
    await (api.needsSetup as (r: unknown) => Promise<unknown>)({})
    expect(tauriCalls).toEqual([['ipc_invoke', { channel: 'auth:needsSetup', payload: {} }]])
  })

  it('does nothing outside Tauri', () => {
    leaveTauri()
    expect(installTauriApi()).toBe(false)
    expect((window as unknown as { api?: unknown }).api).toBeUndefined()
  })

  it('never replaces an existing window.api (Electron preload wins)', () => {
    const existing = { marker: true }
    ;(window as unknown as { api?: unknown }).api = existing
    expect(installTauriApi()).toBe(false)
    expect((window as unknown as { api?: unknown }).api).toBe(existing)
  })
})
