/**
 * Modules — which modules this install shows (see `src/shared/modules.ts`).
 *
 * Every module is on unless the business switched it off in the module
 * picker (settings key `modules.disabled`). The sidebar and `RouteView`
 * read `isEnabled(module)`.
 *
 * `dashboard`, `masters`, `settings`, `auditLog` and `trash` are always on.
 * Outside a provider (unit tests that mount one page) every module counts
 * as on.
 *
 * Anything that changes the choice calls `notifyModulesChanged()`, and
 * every provider re-reads.
 */
import { plainError } from '@renderer/lib/plainError'
import {
  DISABLED_MODULES_SETTING,
  enabledModules,
  isSelectableModuleId,
  parseDisabledModules,
  type SelectableModuleId,
} from '@shared/modules'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'

const MODULES_CHANGED_EVENT = 'erp:modules-changed'

/** Tell every modules provider to re-read the choice. */
export function notifyModulesChanged(): void {
  window.dispatchEvent(new Event(MODULES_CHANGED_EVENT))
}

export interface ModulesContextValue {
  /** Modules the business switched off. */
  disabled: readonly SelectableModuleId[]
  /** True when the module's screens should show. */
  isEnabled: (module: string) => boolean
  /** Save a new picker choice; resolves to an error message or null. */
  saveDisabled: (next: readonly SelectableModuleId[]) => Promise<string | null>
  /** True until the first read finished. */
  loading: boolean
}

const ModulesContext = createContext<ModulesContextValue | null>(null)

function buildIsEnabled(disabled: readonly SelectableModuleId[]): (module: string) => boolean {
  const on = enabledModules({ disabled })
  // Anything that is not a selectable module (dashboard, masters,
  // settings, audit log, recycle bin) is always on.
  return (module) => !isSelectableModuleId(module) || on.has(module)
}

export function ModulesProvider({ children }: { children: ReactNode }) {
  const [disabled, setDisabled] = useState<SelectableModuleId[]>([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      const settings = await window.api.getSettings({})
      const entry = settings.settings.find((s) => s.key === DISABLED_MODULES_SETTING)
      setDisabled(parseDisabledModules(entry?.value))
    } catch {
      // Keep every module on.
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const onChange = () => void load()
    window.addEventListener(MODULES_CHANGED_EVENT, onChange)
    return () => window.removeEventListener(MODULES_CHANGED_EVENT, onChange)
  }, [load])

  const saveDisabled = useCallback(async (next: readonly SelectableModuleId[]) => {
    try {
      const res = await window.api.setSetting({
        key: DISABLED_MODULES_SETTING,
        value: JSON.stringify(next),
      })
      if (!res.ok) return plainError(res)
      setDisabled([...next])
      notifyModulesChanged()
      return null
    } catch (err) {
      return plainError(err)
    }
  }, [])

  const value = useMemo<ModulesContextValue>(
    () => ({
      disabled,
      isEnabled: buildIsEnabled(disabled),
      saveDisabled,
      loading,
    }),
    [disabled, saveDisabled, loading]
  )

  return <ModulesContext.Provider value={value}>{children}</ModulesContext.Provider>
}

const FALLBACK: ModulesContextValue = {
  disabled: [],
  isEnabled: buildIsEnabled([]),
  saveDisabled: async () => 'no modules provider',
  loading: false,
}

/** Module state; every module on outside a provider. */
export function useModules(): ModulesContextValue {
  return useContext(ModulesContext) ?? FALLBACK
}
