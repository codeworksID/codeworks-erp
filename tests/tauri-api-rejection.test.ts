/**
 * The Tauri bridge turns the Rust core's `INTERNAL_ERROR` answer back into a
 * rejected call, because that is where the Electron main process rejects the
 * IPC promise. Screens such as Settings > FX Rates > 'Refresh Now' only
 * handle a rejection (UAT B12).
 */
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({}))

const { createTauriApi } = await import('../src/renderer/src/tauri-api')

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

describe('Tauri bridge: INTERNAL_ERROR rejects like Electron', () => {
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
