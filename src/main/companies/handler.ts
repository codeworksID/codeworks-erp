/**
 * Handlers for `companies:*`. Merged into the module dispatcher's table;
 * the IPC guard has already checked the session and the role, and the
 * shared contract has validated the payload.
 */
import type { RegionInput } from '../region/service'
import { createCompany, listCompanies, removeMember, renameCompany, switchCompany } from './service'

type Wrap = <T>(fn: (d: T) => unknown) => unknown

export function companiesHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'companies:list': wrap(() => ({ ok: true, companies: listCompanies() })),
    'companies:switch': wrap((d: { companyId: number }) => ({
      ok: true,
      company: switchCompany(d.companyId),
    })),
    'companies:create': wrap((d: RegionInput & { name: string }) => ({
      ok: true,
      company: createCompany(d),
    })),
    'companies:rename': wrap((d: { name: string }) => ({ ok: true, company: renameCompany(d) })),
    'companies:removeMember': wrap((d: { userId: string }) => {
      removeMember(d)
      return { ok: true }
    }),
  }
}
