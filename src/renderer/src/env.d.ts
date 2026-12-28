/**
 * Ambient type augmentation for the renderer. Declares `window.api`
 * with the exact shape the preload script exposes, so renderer code
 * can call `await window.api.login(...)` with full
 * IntelliSense and compile-time type checking.
 *
 * Sourced from `@shared/ipc` (the schema-first source of truth) and
 * `@preload/index.ts` (the actual bridge). If a channel is added
 * here, both must be updated or the renderer typecheck breaks.
 */
import type { ErpApi } from '../../preload/index'

declare global {
  interface Window {
    readonly api: ErpApi
  }
}
