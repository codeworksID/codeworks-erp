/**
 * Declares `window.api` for the renderer. The type comes from the method
 * table and the channel schemas in `src/shared`; `tauri-api.ts` builds the
 * object.
 */
import type { ErpApi } from '../../shared/erp-api'

declare global {
  interface Window {
    readonly api: ErpApi
  }
}
