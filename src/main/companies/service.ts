/**
 * The companies of this install (plan multi-company, D8 and D10).
 *
 * The list, the names and the memberships live in the home file; every
 * company's own data lives in its own file (`src/main/db/company-pool.ts`).
 * The caller's company always comes from their session.
 */
import type { CompanyItem } from '@shared/ipc-modules/companies'
import { seedChartOfAccounts } from '../accounting/service'
import { audit } from '../audit/writer'
import {
  type Actor,
  getCurrentActor,
  getCurrentSenderId,
  actorCompanyId as sessionCompanyId,
} from '../auth/actor-context'
import { switchSessionCompany } from '../auth/session-registry'
import { runInCompany } from '../db/company-context'
import {
  CompanyUnavailableError,
  createCompanyFile,
  discardCompanyFile,
  ensureHomeCompany,
  getCompanyDb,
  isCompanyAvailable,
  memberCompanies,
  roleIn,
  syncUsersCopy,
} from '../db/company-pool'
import { getHomeDb } from '../db/connection'
import { applyRegion, effectiveRegion, type RegionInput, validateRegion } from '../region/service'
import { isLastActiveAdmin, revokeUserSessions, UserManagementError } from '../users/service'

const nowUtc = (): number => Math.floor(Date.now() / 1000)

function requireActor(): Actor {
  const actor = getCurrentActor()
  if (!actor) throw new Error('companies: no signed-in user')
  return actor
}

/** One company as its member sees it. Throws when they are not a member. */
function companyItem(id: number, userId: string, currentId: number): CompanyItem {
  const row = getHomeDb().prepare('SELECT name FROM companies WHERE id = ?').get(id) as
    | { name: string }
    | undefined
  const role = roleIn(id, userId)
  if (!row || role === null) throw new CompanyUnavailableError(id)
  const available = isCompanyAvailable(id)
  const region = available ? effectiveRegion(getCompanyDb(id)) : null
  return {
    id,
    name: row.name,
    role,
    isCurrent: id === currentId,
    country: region?.country ?? '',
    baseCurrency: region?.baseCurrency ?? '',
    available,
  }
}

/** `companies:list`: the companies the caller belongs to. */
export function listCompanies(): CompanyItem[] {
  ensureHomeCompany()
  const actor = requireActor()
  const current = sessionCompanyId(actor)
  return memberCompanies(actor.userId).map((id) => companyItem(id, actor.userId, current))
}

/** `companies:switch`: move the calling window's session to a company. */
export function switchCompany(companyId: number): CompanyItem {
  ensureHomeCompany()
  const actor = requireActor()
  const item = companyItem(companyId, actor.userId, companyId)
  const senderId = getCurrentSenderId()
  if (!item.available || senderId === undefined) throw new CompanyUnavailableError(companyId)
  const tokenHash = switchSessionCompany(senderId, {
    companyId,
    role: item.role,
    homeAdmin: roleIn(1, actor.userId) === 'admin',
  })
  getHomeDb()
    .prepare('UPDATE sessions SET company_id = ? WHERE token_hash = ?')
    .run(companyId, tokenHash)
  return item
}

/**
 * `companies:create`: a new file with the starter accounts and the chosen
 * region, then the company itself with the caller as its administrator.
 * Any failure removes the new file again; the caller is not switched.
 */
export function createCompany(input: RegionInput & { name: string }): CompanyItem {
  ensureHomeCompany()
  const actor = requireActor()
  const name = input.name.trim()
  const { country, baseCurrency, timezone, fiscalYearStartMonth } = input
  const region: RegionInput = { country, baseCurrency, timezone, fiscalYearStartMonth }
  validateRegion(region)

  const home = getHomeDb()
  const now = nowUtc()
  const { id } = home.prepare('SELECT COALESCE(MAX(id), 1) + 1 AS id FROM companies').get() as {
    id: number
  }
  const db = createCompanyFile(id, now)
  try {
    syncUsersCopy(id)
    seedChartOfAccounts(db)
    runInCompany(id, () => applyRegion(region))
    home.transaction(() => {
      home
        .prepare(
          'INSERT INTO companies (id, name, created_at, created_by_user_id) VALUES (?, ?, ?, ?)'
        )
        .run(id, name, now, actor.userId)
      home
        .prepare(
          "INSERT INTO company_users (company_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?)"
        )
        .run(id, actor.userId, now)
      audit({
        entity: 'company',
        entityId: String(id),
        action: 'create',
        after: { id, name, country, baseCurrency },
        tsUtc: now,
      })
      // The copy now knows the caller is an administrator here.
      syncUsersCopy(id, actor.userId)
    })()
  } catch (err) {
    discardCompanyFile(id)
    throw err
  }
  return companyItem(id, actor.userId, sessionCompanyId(actor))
}

/** `companies:rename`: rename the caller's current company. */
export function renameCompany(input: { name: string }): CompanyItem {
  ensureHomeCompany()
  const actor = requireActor()
  const id = sessionCompanyId(actor)
  const name = input.name.trim()
  const home = getHomeDb()
  home.transaction(() => {
    const before = home.prepare('SELECT name FROM companies WHERE id = ?').get(id) as {
      name: string
    }
    home.prepare('UPDATE companies SET name = ? WHERE id = ?').run(name, id)
    audit({
      entity: 'company',
      entityId: String(id),
      action: 'update',
      before: { name: before.name },
      after: { name },
    })
  })()
  return companyItem(id, actor.userId, id)
}

/** `companies:removeMember`: take a person out of the current company. */
export function removeMember(input: { userId: string }): void {
  ensureHomeCompany()
  const { userId } = input
  const companyId = sessionCompanyId(requireActor())
  const home = getHomeDb()
  const role = roleIn(companyId, userId)
  const live = home.prepare('SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL').get(userId)
  if (role === null || live === undefined) {
    throw new UserManagementError('USERS_NOT_FOUND', `user_not_found: ${userId}`)
  }
  if (isLastActiveAdmin(companyId, userId)) {
    throw new UserManagementError('USERS_LAST_ADMIN', 'cannot_remove_last_active_admin')
  }
  if (memberCompanies(userId).length === 1) {
    throw new UserManagementError('USERS_LAST_COMPANY', `user_last_company: ${userId}`)
  }
  home.transaction(() => {
    home
      .prepare('DELETE FROM company_users WHERE company_id = ? AND user_id = ?')
      .run(companyId, userId)
    // Company 1 keeps the role on the person; a non-member is a plain user.
    if (companyId === 1) home.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(userId)
    revokeUserSessions(userId)
    audit({
      entity: 'users',
      entityId: userId,
      action: 'update',
      before: { companyId, member: true, role },
      after: { companyId, member: false },
    })
  })()
  syncUsersCopy(companyId, userId)
}
