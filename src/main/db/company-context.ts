/**
 * Which company the running call works in (plan multi-company, D1).
 *
 * The IPC guard runs every company-scope handler inside `runInCompany`;
 * `getDb()` then answers with that company's file. The value follows
 * awaits and nests: an inner call sees its own company and the outer one
 * is back afterwards, also when the inner one throws. Outside any call
 * (boot, scheduler, tests) it is undefined, which means the home file.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'

/** Company 1 lives in the home file, next to people and sign-ins. */
export const HOME_COMPANY_ID = 1

const storage = new AsyncLocalStorage<number>()

export function runInCompany<T>(companyId: number, fn: () => T): T {
  return storage.run(companyId, fn)
}

export function currentCompanyId(): number | undefined {
  return storage.getStore()
}

/**
 * Where exported documents of the current company go. Company 1 keeps
 * `<userData>/exports`; the others get their own folder, because document
 * numbers (and so file names) repeat between companies.
 */
export function companyExportsDir(userDataPath: string): string {
  const id = currentCompanyId() ?? HOME_COMPANY_ID
  const base = join(userDataPath, 'exports')
  return id === HOME_COMPANY_ID ? base : join(base, `company-${id}`)
}
