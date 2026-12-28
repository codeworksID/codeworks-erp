/**
 * Journal entries of a document as LinkedDocuments rows: each posting,
 * payment and void reversal, labelled with its translated source kind and
 * its base-currency (IDR) amount. Clicking opens the Accounting journal.
 */
import { isVoidRef, refKind, refKindLabelKey } from '@renderer/pages/accounting/journalRefs'
import { baseCurrency } from '@renderer/state/Region'
import type { JournalEntry } from '@shared/ipc'
import Decimal from 'decimal.js'
import type { LinkedDocumentItem } from './LinkedDocuments'

/** Σ debit of an entry (balanced, so it equals Σ credit) — base currency. */
export function journalEntryAmount(entry: Pick<JournalEntry, 'lines'>): string {
  return entry.lines
    .reduce((acc, l) => {
      try {
        return acc.plus(new Decimal(l.debit || '0'))
      } catch {
        return acc
      }
    }, new Decimal(0))
    .toFixed(4)
}

export function journalLinkedItems(
  entries: readonly JournalEntry[],
  t: (key: string) => string,
  onOpen?: () => void
): LinkedDocumentItem[] {
  return entries.map((e) => {
    const label = t(refKindLabelKey(refKind(e.refType)))
    return {
      key: `journal-${e.id}`,
      kind: 'journal' as const,
      number: isVoidRef(e.refType) ? `${label} · ${t('accounting.ref.voidTag')}` : label,
      amount: journalEntryAmount(e),
      currency: baseCurrency(),
      date: e.tsUtc,
      ...(onOpen ? { onOpen } : {}),
    }
  })
}
