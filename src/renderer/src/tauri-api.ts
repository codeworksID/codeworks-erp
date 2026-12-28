import { invoke } from '@tauri-apps/api/core'
import type { ErpApi } from '../../preload'
import { API_METHODS } from '../../shared/api-methods'
import { isModuleChannelName } from '../../shared/ipc-modules/prefixes'

const SESSION_LOST_EVENT = 'erp:session-lost'

function isInternalError(res: unknown): res is { message: string } {
  return (
    typeof res === 'object' &&
    res !== null &&
    (res as { ok?: unknown }).ok === false &&
    (res as { code?: unknown }).code === 'INTERNAL_ERROR' &&
    typeof (res as { message?: unknown }).message === 'string'
  )
}

/**
 * Calls the single Tauri command that fronts the core dispatcher. The
 * backend answers with the same envelope the Electron main process
 * returns, so the result is handed back untouched; a transport failure
 * from `invoke` propagates to the caller.
 *
 * One exception: where the Electron main process lets an unmapped handler
 * error reject the IPC promise, the Rust core answers
 * `{ ok:false, code:'INTERNAL_ERROR', message }` instead (it never panics).
 * That answer is turned back into a rejection here, so screens that only
 * handle a thrown error (for example FX "Refresh Now") take their error path
 * exactly as they do on Electron.
 */
async function send(channel: string, payload: unknown): Promise<unknown> {
  const res = await invoke('ipc_invoke', { channel, payload })
  if (isInternalError(res)) {
    throw new Error(res.message)
  }
  if (
    typeof res === 'object' &&
    res !== null &&
    (res as { ok?: unknown }).ok === false &&
    (res as { code?: unknown }).code === 'UNAUTHENTICATED'
  ) {
    window.dispatchEvent(new CustomEvent(SESSION_LOST_EVENT))
  }
  return res
}

/**
 * Builds the renderer `window.api` from the same method table the
 * preload uses, sending every call through `ipc_invoke`. Screens keep
 * calling `window.api.<method>(request)` and never learn which shell
 * hosts them.
 */
export function createTauriApi(): ErpApi {
  const api: Record<string, unknown> = {}
  for (const [method, channel, arg] of API_METHODS) {
    if (arg === 'required') {
      api[method] = (request: unknown) => send(channel, request)
    } else if (arg === 'default') {
      api[method] = (request: unknown = {}) => send(channel, request)
    } else {
      api[method] = () => send(channel, {})
    }
  }
  api.call = async (channel: string, request: unknown): Promise<unknown> => {
    if (!isModuleChannelName(String(channel))) {
      throw new Error(`Not a module channel: ${String(channel)}`)
    }
    return send(String(channel), request)
  }
  return api as unknown as ErpApi
}

/**
 * Installs the Tauri bridge only inside a Tauri window, and never
 * replaces an `api` another shell already exposed (the Electron preload
 * wins when both worlds are present).
 */
export function installTauriApi(): boolean {
  const w = window as unknown as { api?: ErpApi; __TAURI_INTERNALS__?: unknown }
  if (w.__TAURI_INTERNALS__ === undefined || w.api !== undefined) return false
  w.api = createTauriApi()
  return true
}
