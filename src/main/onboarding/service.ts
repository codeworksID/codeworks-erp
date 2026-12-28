/**
 * Onboarding status — drives the dashboard "Getting started" checklist.
 *
 * Every step is derived from real data (no "mark as done" flags), so the
 * checklist ticks itself off as the user actually sets the business up
 * and can never drift from reality. Counts exclude soft-deleted rows.
 */
import { listSnapshots } from '../backup/snapshot'
import { getCompanyProfile } from '../company/service'
import { getDb } from '../db/connection'

export interface OnboardingStatus {
  /** Company name is filled in (letterhead on every document). */
  companyProfile: boolean
  customers: number
  suppliers: number
  items: number
  /** Purchase orders + vendor bills — the first stock bought in. */
  purchases: number
  invoices: number
  /** Snapshot files in the backups folder (manual + automatic). */
  backups: number
  /** Skip the welcome dialog (unpackaged e2e runs). */
  suppressWelcome: boolean
}

function countActive(table: string): number {
  return (
    getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE deleted_at IS NULL`).get() as {
      n: number
    }
  ).n
}

export async function getOnboardingStatus(
  backupsDir: string,
  options: { suppressWelcome?: boolean } = {}
): Promise<OnboardingStatus> {
  const backups = await listSnapshots({ dir: backupsDir, kind: 'all' }).catch(() => [])
  return {
    companyProfile: getCompanyProfile().name.trim().length > 0,
    customers: countActive('customers'),
    suppliers: countActive('suppliers'),
    items: countActive('items'),
    purchases: countActive('purchase_orders') + countActive('vendor_bills'),
    invoices: countActive('sales_invoices'),
    backups: backups.length,
    suppressWelcome: options.suppressWelcome === true,
  }
}
