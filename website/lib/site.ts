/** Where the site is served; canonical and language links are built from it. */
export const SITE_URL = 'https://erp.codeworks.co.id'

export const SOURCE_URL = 'https://github.com/codeworksID/codeworks-erp'
export const LICENSE_URL = `${SOURCE_URL}/blob/main/LICENSE.txt`
export const ISSUES_URL = `${SOURCE_URL}/issues`
export const RELEASES_URL = `${SOURCE_URL}/releases/latest`

/**
 * TODO: set to true once SOURCE_URL is public and has its first release.
 * Until then those addresses are a 404 for visitors, so the site hides every
 * link to them and says "coming soon" where the download would be.
 */
export const SOURCE_PUBLISHED: boolean = false

/**
 * The installer link: `DOWNLOAD_URL` when set, otherwise the latest GitHub
 * release. `null` while there is nothing to download yet.
 */
export function downloadUrl(): string | null {
  return process.env.DOWNLOAD_URL?.trim() || (SOURCE_PUBLISHED ? RELEASES_URL : null)
}

/** Contacts shown in the footer and the FAQ; empty when they are not set. */
export function supportContacts(): { email: string; whatsapp: string } {
  return {
    email: process.env.SUPPORT_EMAIL?.trim() ?? '',
    whatsapp: process.env.SUPPORT_WHATSAPP?.trim() ?? '',
  }
}
