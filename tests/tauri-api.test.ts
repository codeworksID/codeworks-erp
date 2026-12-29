/**
 * `window.api` — the bridge between the screens and the Rust core.
 *
 * Covered:
 *   - one function per row of `API_METHODS` (178 methods) + `call`;
 *   - every method sends its channel and payload through the single Tauri
 *     command `ipc_invoke`, with and without an argument;
 *   - the backend's answer is returned untouched;
 *   - `call` only accepts module channels, and every module channel has a
 *     known prefix;
 *   - an UNAUTHENTICATED answer fires the `erp:session-lost` DOM event;
 *   - `installTauriApi` only installs inside Tauri and never overwrites
 *     an existing `window.api`.
 */
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTauriApi, installTauriApi } from '../src/renderer/src/tauri-api'
import { API_METHODS } from '../src/shared/api-methods'
import { ipcChannels } from '../src/shared/ipc'
import { moduleChannels } from '../src/shared/ipc-modules'
import { isModuleChannelName } from '../src/shared/ipc-modules/prefixes'

type AnyApi = Record<string, (...args: unknown[]) => Promise<unknown>>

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
  useTauri()
})

afterEach(() => {
  leaveTauri()
  delete (window as unknown as Record<string, unknown>).api
})

describe('Tauri window.api bridge', () => {
  it('has one function per row of the method table, plus call', () => {
    const api = createTauriApi() as unknown as AnyApi
    const names = [...API_METHODS.map(([method]) => method as string), 'call'].sort()
    expect(names.length).toBe(179)
    expect(new Set(names).size).toBe(179)
    expect(Object.keys(api).sort()).toEqual(names)
    for (const name of names) expect(typeof api[name], name).toBe('function')
  })

  it('sends the channel and the request of every method', async () => {
    const api = createTauriApi() as unknown as AnyApi
    for (const [name, channel, arg] of API_METHODS) {
      tauriCalls = []
      await (api[name] as (r: unknown) => Promise<unknown>)(REQUEST)
      const payload = arg === 'none' ? {} : REQUEST
      expect(tauriCalls, name).toEqual([['ipc_invoke', { channel, payload }]])
    }
  })

  it('sends {} when a method that declares a default is called without an argument', async () => {
    const api = createTauriApi() as unknown as AnyApi
    for (const [name, channel, arg] of API_METHODS) {
      tauriCalls = []
      await (api[name] as () => Promise<unknown>)()
      const [, args] = tauriCalls[0] as [string, { channel: string; payload?: unknown }]
      expect(args.channel, name).toBe(channel)
      expect(args.payload ?? null, name).toEqual(arg === 'required' ? null : {})
    }
  })

  it('every module channel matches a module prefix', () => {
    expect(Object.keys(moduleChannels).filter((c) => !isModuleChannelName(c))).toEqual([])
  })

  it('covers every core channel exactly once', async () => {
    const tauriApi = createTauriApi() as unknown as AnyApi
    for (const name of Object.keys(tauriApi).filter((n) => n !== 'call')) {
      await (tauriApi[name] as (r: unknown) => Promise<unknown>)(REQUEST)
    }
    const sent = tauriCalls.map(([, args]) => (args as { channel: string }).channel).sort()
    const core = Object.keys(ipcChannels)
      .filter((c) => !isModuleChannelName(c))
      .sort()
    expect(core.length).toBe(178)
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

  it('never replaces an existing window.api', () => {
    const existing = { marker: true }
    ;(window as unknown as { api?: unknown }).api = existing
    expect(installTauriApi()).toBe(false)
    expect((window as unknown as { api?: unknown }).api).toBe(existing)
  })
})
