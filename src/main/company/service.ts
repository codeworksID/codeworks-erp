/**
 * Company profile (Phase 1, B2) — stored as JSON in the settings key
 * `company.profile`:
 *   { name, address, phone, email, npwp, logoDataUrl? }
 *
 * `getCompanyProfile` is readable by any authenticated user (documents
 * print the letterhead); `updateCompanyProfile` is admin-only (IPC
 * policy) and validated with `companyProfileSchema` — the logo must be a
 * base64 png/jpeg/webp data URL of at most ~300 KB. Writes go through
 * the settings service, so the change is audited.
 */
import {
  type CompanyProfile,
  companyProfileIdSchema,
  companyProfileSchema,
} from '../../shared/companyProfile'
import { getCurrentActorUserId } from '../auth/actor-context'
import { currentCompanyId, HOME_COMPANY_ID } from '../db/company-context'
import { nameUnnamedHomeCompany } from '../db/company-pool'
import { getDb } from '../db/connection'
import { effectiveRegion } from '../region/service'
import { setSetting } from '../settings/service'

export const COMPANY_PROFILE_SETTING_KEY = 'company.profile'

export { type CompanyProfile, companyProfileSchema }

export const EMPTY_COMPANY_PROFILE: CompanyProfile = {
  name: '',
  address: '',
  phone: '',
  email: '',
  npwp: '',
  nitku: '',
  logoDataUrl: null,
}

/**
 * The answered / stored shape for the effective country: Indonesia keeps
 * NPWP / NITKU and has no `taxId` key; anywhere else `taxId` follows `email`
 * (an update outside ID still drops NPWP / NITKU, design D6).
 */
function forCountry(profile: CompanyProfile): CompanyProfile {
  const normalized: CompanyProfile = { ...EMPTY_COMPANY_PROFILE, ...profile }
  if (effectiveRegion().country === 'ID') {
    delete normalized.taxId
    return normalized
  }
  return {
    name: normalized.name,
    address: normalized.address,
    phone: normalized.phone,
    email: normalized.email,
    taxId: normalized.taxId ?? '',
    npwp: normalized.npwp,
    nitku: normalized.nitku ?? '',
    logoDataUrl: normalized.logoDataUrl ?? null,
  }
}

/** Stored profile, or the empty profile when unset / unreadable. */
export function getCompanyProfile(): CompanyProfile {
  const country = effectiveRegion().country
  const schema = country === 'ID' ? companyProfileIdSchema : companyProfileSchema
  const row = getDb()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(COMPANY_PROFILE_SETTING_KEY) as { value: string | null } | undefined
  if (!row?.value) return forCountry({ ...EMPTY_COMPANY_PROFILE })
  try {
    const parsed = schema.safeParse(JSON.parse(row.value))
    if (parsed.success) return forCountry({ ...EMPTY_COMPANY_PROFILE, ...parsed.data })
  } catch {
    // fall through
  }
  return forCountry({ ...EMPTY_COMPANY_PROFILE })
}

/** Validate + store. Throws a ZodError on invalid input. */
export function updateCompanyProfile(input: unknown): CompanyProfile {
  const country = effectiveRegion().country
  // NPWP / NITKU are plain strings at the IPC boundary; their Indonesian
  // format rules apply only while the country is ID (design D6).
  const schema = country === 'ID' ? companyProfileIdSchema : companyProfileSchema
  const profile = schema.parse(input)
  const normalized = forCountry(profile)
  if (country !== 'ID') {
    // A company outside Indonesia keeps neither NPWP nor NITKU (design D6).
    normalized.npwp = ''
    normalized.nitku = ''
  }
  getDb().transaction(() => {
    setSetting({
      key: COMPANY_PROFILE_SETTING_KEY,
      value: JSON.stringify(normalized),
      actorUserId: getCurrentActorUserId(),
    })
    if ((currentCompanyId() ?? HOME_COMPANY_ID) === HOME_COMPANY_ID) {
      nameUnnamedHomeCompany(normalized.name)
    }
  })()
  return normalized
}
