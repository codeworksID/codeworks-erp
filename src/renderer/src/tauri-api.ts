import { askToLeave } from '@renderer/state/unsaved'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { API_METHODS } from '../../shared/api-methods'
import type { ErpApi } from '../../shared/erp-api'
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
 * backend answers with an `{ ok, ... }` envelope that is handed back
 * untouched; a transport failure from `invoke` propagates to the caller.
 *
 * One exception: `{ ok:false, code:'INTERNAL_ERROR', message }`, the core's
 * answer to an error no channel maps, is turned into a rejection, so screens
 * that only handle a thrown error (for example FX "Refresh Now") take their
 * error path.
 */
async function ask(channel: string, payload: unknown): Promise<unknown> {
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
 * These take as long as the books are big, belong to no company and go on
 * without the page: a company switch need not wait for them.
 */
const BACKUP_CHANNELS: readonly string[] = ['backup:createNow', 'offsite:copyNow']

/**
 * The core works in the company of the session, so a call that crosses a
 * company switch would be carried out in the other company. The switch waits
 * for the calls under way; calls made meanwhile wait for the switch, and are
 * never sent when it worked: the page they belong to is about to reload.
 */
function createSender(): typeof ask {
  const underWay = new Set<Promise<unknown>>()
  let switching: Promise<boolean> | null = null

  return async (channel, payload) => {
    while (switching) {
      if (await switching) return new Promise(() => {})
    }
    if (channel === 'companies:switch') {
      let settle: (moved: boolean) => void = () => {}
      switching = new Promise((resolve) => {
        settle = resolve
      })
      let moved = true
      try {
        await Promise.allSettled(underWay)
        const res = await ask(channel, payload)
        moved = (res as { ok?: unknown } | null)?.ok === true
        return res
      } finally {
        // A call that throws may have switched; `openCompany` reloads then too.
        if (!moved) switching = null
        settle(moved)
      }
    }
    const call = ask(channel, payload)
    if (BACKUP_CHANNELS.includes(channel)) return call
    underWay.add(call)
    try {
      return await call
    } finally {
      underWay.delete(call)
    }
  }
}

/**
 * Builds the renderer `window.api` from the method table, sending every
 * call through `ipc_invoke`.
 */
export function createTauriApi(): ErpApi {
  const send = createSender()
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
 * Closing the window does not fire `beforeunload` in Tauri. Ask forms and
 * dialogs ourselves, and the person when one has unsaved changes.
 */
async function askBeforeClosing(): Promise<void> {
  await getCurrentWindow().onCloseRequested(async (event) => {
    if (!(await askToLeave())) event.preventDefault()
  })
}

/**
 * Installs the Tauri bridge only inside a Tauri window, and never
 * replaces an `api` that is already there (tests install their own).
 */
export function installTauriApi(): boolean {
  const w = window as unknown as { api?: ErpApi; __TAURI_INTERNALS__?: unknown }
  if (w.__TAURI_INTERNALS__ === undefined || w.api !== undefined) return false
  w.api = createTauriApi()
  askBeforeClosing().catch((err) => console.error('[erp] close question unavailable', err))
  return true
}
