/**
 * Navigation helpers for components that may render outside the app shell.
 *
 *   - `useOptionalNavigate()` returns the router's `navigate` or
 *     `undefined` when there is no `<RouteProvider>` above (isolated page
 *     tests, storybook-style renders). `useRoute()` always calls
 *     `useContext` before it throws, so the hook order is stable.
 *   - `requestSettingsTab()` / `consumeRequestedSettingsTab()` let a
 *     caller deep-link into a specific Settings tab ("Edit design & logo"
 *     in the document preview opens the Document Design tab).
 */
import { type RouteKey, useRoute } from '@renderer/router'

export function useOptionalNavigate(): ((key: RouteKey) => void) | undefined {
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: useRoute() always calls useContext before it can throw, so hook order is stable.
    return useRoute().navigate
  } catch {
    return undefined
  }
}

export type SettingsTabId =
  | 'localization'
  | 'docDesigner'
  | 'numbering'
  | 'backup'
  | 'fxRates'
  | 'companies'

/** Fired on `window` when a tab is requested. */
export const SETTINGS_TAB_EVENT = 'erp:settings-tab'

let requestedSettingsTab: SettingsTabId | null = null

/** Ask the next SettingsPage mount to open on `tab`. */
export function requestSettingsTab(tab: SettingsTabId): void {
  requestedSettingsTab = tab
  // Settings may be open already; it then switches right away.
  window.dispatchEvent(new Event(SETTINGS_TAB_EVENT))
}

/** Read and clear the pending Settings tab request. */
export function consumeRequestedSettingsTab(): SettingsTabId | null {
  const tab = requestedSettingsTab
  requestedSettingsTab = null
  return tab
}
