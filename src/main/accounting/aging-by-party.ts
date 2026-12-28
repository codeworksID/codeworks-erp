/**
 * Aging grouped by customer / supplier, from the same GL open items that
 * `getARAgingsFromJournal` / `getAPAgingsFromJournal` bucket — so a
 * per-party breakdown always adds up to the aging cards, including for a
 * past `asOf`. Base currency (IDR).
 */
import Decimal from 'decimal.js'
import { baseCurrency } from '../region/service'
import {
  type AgingReport,
  agingBucketFor,
  type BucketKey,
  buildAgingReport,
  listOpenPayables,
  listOpenReceivables,
} from './service'

export interface AgingPartyItem {
  docId: string
  docType: 'sales_invoice' | 'vendor_bill'
  documentNumber: string | null
  dueAtUtc: number
  open: string
  bucket: BucketKey
}

export interface AgingPartyRow extends Omit<AgingReport, 'asOf' | 'baseCurrency'> {
  partyId: string
  partyName: string
  items: AgingPartyItem[]
}

export interface AgingByPartyReport {
  kind: 'ar' | 'ap'
  asOf: number
  baseCurrency: string
  /** Largest total first. */
  parties: AgingPartyRow[]
  /** Identical to the AR/AP aging report for the same `asOf`. */
  totals: AgingReport
}

export function getAgingByParty(input: { kind: 'ar' | 'ap'; asOf: number }): AgingByPartyReport {
  const open = input.kind === 'ar' ? listOpenReceivables(input.asOf) : listOpenPayables(input.asOf)
  const byParty = new Map<string, { partyName: string; items: typeof open }>()
  for (const item of open) {
    const entry = byParty.get(item.partyId) ?? { partyName: item.partyName, items: [] }
    entry.items.push(item)
    byParty.set(item.partyId, entry)
  }

  const parties: AgingPartyRow[] = [...byParty.entries()].map(([partyId, entry]) => {
    const { buckets, counts, total } = buildAgingReport(input.asOf, entry.items)
    return {
      partyId,
      partyName: entry.partyName,
      buckets,
      counts,
      total,
      items: entry.items
        .slice()
        .sort((a, b) => a.dueAtUtc - b.dueAtUtc)
        .map((i) => ({
          docId: i.docId,
          docType: i.docType,
          documentNumber: i.documentNumber,
          dueAtUtc: i.dueAtUtc,
          open: i.open.toFixed(4),
          bucket: agingBucketFor(input.asOf, i.dueAtUtc),
        })),
    }
  })
  parties.sort((a, b) => new Decimal(b.total).comparedTo(new Decimal(a.total)))

  return {
    kind: input.kind,
    asOf: input.asOf,
    baseCurrency: baseCurrency(),
    parties,
    totals: { ...buildAgingReport(input.asOf, open), baseCurrency: baseCurrency() },
  }
}
