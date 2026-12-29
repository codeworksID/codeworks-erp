/**
 * Companies — the companies the signed-in user belongs to, and the one this
 * window works in (plan multi-company, D15).
 *
 * The current company comes from the main-side session, never from the
 * renderer: switching asks main to move the session and then reloads the
 * window, so no screen can keep showing the other company's data.
 *
 * Until the list arrives (or when it cannot, as in isolated tests) nothing
 * is hidden: main enforces every rule anyway.
 */
import { clearTemplateConfigCache } from '@renderer/lib/documentTemplateConfig'
import type { CompanyItem } from '@shared/ipc-modules/companies'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { askToLeave, letNextUnloadThrough } from './unsaved'

/** The company that holds the install-wide actions (backups, new companies). */
export const HOME_COMPANY_ID = 1

export interface CompaniesValue {
  /** Null until loaded. */
  companies: CompanyItem[] | null
  current: CompanyItem | null
  /** False only when the user is known not to be an admin of company 1. */
  isHomeAdmin: boolean
  refresh: () => Promise<void>
}

const CompaniesContext = createContext<CompaniesValue>({
  companies: null,
  current: null,
  isHomeAdmin: true,
  refresh: async () => {},
})

export function CompaniesProvider({ children }: { children: ReactNode }) {
  const [companies, setCompanies] = useState<CompanyItem[] | null>(null)

  const refresh = useCallback(async () => {
    try {
      const res = await window.api.call('companies:list', {})
      if (res.ok && Array.isArray(res.companies)) setCompanies(res.companies)
    } catch {
      // No list: the switcher stays hidden.
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const value = useMemo<CompaniesValue>(
    () => ({
      companies,
      current: companies?.find((c) => c.isCurrent) ?? null,
      isHomeAdmin:
        companies === null || companies.some((c) => c.id === HOME_COMPANY_ID && c.role === 'admin'),
      refresh,
    }),
    [companies, refresh]
  )
  return <CompaniesContext.Provider value={value}>{children}</CompaniesContext.Provider>
}

export function useCompanies(): CompaniesValue {
  return useContext(CompaniesContext)
}

/** `openCompany` answer when the person kept their unsaved changes. */
export const STAYED = 'STAYED'

/**
 * Move this window to another company. Unsaved changes are asked about first:
 * once the core has switched, the reload must happen, or this screen would
 * save into the other company. Resolves to STAYED, to an error code when the
 * core refuses, or to null when the window reloads on the dashboard. A call
 * that throws may have switched all the same, so the window reloads then too
 * and shows whichever company the session is in.
 */
export async function openCompany(
  companyId: number,
  reload: () => void = () => window.location.reload()
): Promise<string | null> {
  if (!(await askToLeave())) return STAYED
  try {
    const res = await window.api.call('companies:switch', { companyId })
    if (!res.ok) return res.code
  } catch (err) {
    console.error('[erp] company switch', err)
  }
  letNextUnloadThrough()
  clearTemplateConfigCache()
  window.location.hash = '#/'
  reload()
  return null
}

type T = (key: string, vars?: Record<string, string | number>) => string

/** Text for a refused `companies:*` call. */
export function companyErrorMessage(t: T, code: string): string {
  switch (code) {
    case 'COMPANY_NOT_FOUND':
      return t('companies.err.notFound')
    case 'INVALID_TIMEZONE':
      return t('companies.err.timezone')
    default:
      return t('companies.err.failed')
  }
}
