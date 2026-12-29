/**
 * The bridge turns the Rust core's `INTERNAL_ERROR` answer into a rejected
 * call. Screens such as Settings > FX Rates > 'Refresh Now' only
 * handle a rejection (UAT B12).
 */
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTauriApi } from '../src/renderer/src/tauri-api'

type BridgeApi = {
  refreshFxRates: (request: unknown) => Promise<unknown>
  call: (channel: string, request: unknown) => Promise<unknown>
}
let reply: unknown

beforeEach(() => {
  mockIPC(() => reply)
})

afterEach(() => {
  clearMocks()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

describe('Tauri bridge: company switch', () => {
  /** Calls as the core received them, each answered by hand. */
  function manualCore() {
    const calls: { channel: string; answer: (value: unknown) => void }[] = []
    mockIPC(
      (_cmd, args) =>
        new Promise((answer) => {
          calls.push({ channel: (args as { channel: string }).channel, answer })
        })
    )
    return { calls, sent: () => calls.map((c) => c.channel) }
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

  it('waits for a save under way, and nothing follows it into the other company', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    const core = manualCore()
    const save = api.call('bank:autoMatch', {})
    const move = api.call('companies:switch', { companyId: 2 })
    const late = vi.fn()
    void api.refreshFxRates({}).then(late, late)
    await settle()
    expect(core.sent()).toEqual(['bank:autoMatch'])
    core.calls[0]?.answer({ ok: true })
    await expect(save).resolves.toEqual({ ok: true })
    await settle()
    expect(core.sent()).toEqual(['bank:autoMatch', 'companies:switch'])
    core.calls[1]?.answer({ ok: true })
    await expect(move).resolves.toEqual({ ok: true })
    await settle()
    expect(core.calls).toHaveLength(2)
    expect(late).not.toHaveBeenCalled()
  })

  it('does not wait for a backup under way', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    const core = manualCore()
    void api.call('offsite:copyNow', {})
    void api.call('companies:switch', { companyId: 2 })
    await settle()
    expect(core.sent()).toEqual(['offsite:copyNow', 'companies:switch'])
  })

  it('sends the waiting calls when the switch is refused', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    const core = manualCore()
    const move = api.call('companies:switch', { companyId: 2 })
    const next = api.refreshFxRates({})
    await settle()
    core.calls[0]?.answer({ ok: false, code: 'COMPANY_NOT_FOUND', message: 'm' })
    await expect(move).resolves.toMatchObject({ ok: false })
    await settle()
    expect(core.calls).toHaveLength(2)
    core.calls[1]?.answer({ ok: true })
    await expect(next).resolves.toEqual({ ok: true })
  })
})

describe('Tauri bridge: INTERNAL_ERROR rejects', () => {
  it('rejects with the core message so the screen error path runs', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    reply = {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'fx_provider_not_configured: set an FX provider first',
    }
    await expect(api.refreshFxRates({})).rejects.toThrow(
      'fx_provider_not_configured: set an FX provider first'
    )
    await expect(api.refreshFxRates({})).rejects.toBeInstanceOf(Error)
  })

  it('also rejects through `call` for module channels', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    reply = {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'sequence_exhausted: customer',
    }
    await expect(api.call('bank:autoMatch', {})).rejects.toThrow('sequence_exhausted: customer')
  })

  it('keeps every other failure envelope as a resolved answer', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    for (const code of ['IPC_VALIDATION_FAILED', 'FORBIDDEN', 'NOT_FOUND', 'FX_RATE_NOT_FOUND']) {
      reply = { ok: false, code, message: 'm' }
      await expect(api.refreshFxRates({})).resolves.toEqual({
        ok: false,
        code,
        message: 'm',
      })
    }
  })

  it('does not reject an INTERNAL_ERROR answer without a message string', async () => {
    const api = createTauriApi() as unknown as BridgeApi
    reply = { ok: false, code: 'INTERNAL_ERROR' }
    await expect(api.refreshFxRates({})).resolves.toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
    })
  })
})
