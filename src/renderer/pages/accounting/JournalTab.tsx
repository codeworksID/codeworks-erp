/**
 * JournalTab — formatted list of journal entries.
 *
 * Columns: Tanggal · Sumber (document link) · Keterangan · Akun · Jumlah.
 * Filters: Manual / Otomatis chips with counts, DateRangePicker, search.
 * Exports use the visible rows. Row click opens the detail dialog (lines
 * with account names, formatted debit/credit, source document link, Edit
 * for manual entries only — system entries are immutable).
 */
import { DataTable } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { type DateRange, DateRangePicker } from '@renderer/components/ui/date-range-picker'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { useT } from '@renderer/i18n/LocaleProvider'
import { compareDays, dateInputToEpochSeconds, useFormatters } from '@renderer/lib/format'
import { DateCell, MoneyCell } from '@renderer/pages/shared/Field'
import { baseCurrency } from '@renderer/state/Region'
import type { Account, JournalEntry } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import { Eye, Pencil, Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { JournalRefLink } from './JournalRefLink'
import { isVoidRef, parseMemoDocNumber, refKind, refKindLabelKey } from './journalRefs'

type T = (key: string, vars?: Record<string, string | number>) => string

/** A journal line side converted to the IDR base with its locked rate. */
export function lineBase(
  amount: string,
  line: { currencyCode: string; fxRateLocked: string }
): Decimal {
  let a: Decimal
  try {
    a = new Decimal(amount && amount.trim() !== '' ? amount : '0')
  } catch {
    a = new Decimal(0)
  }
  if (line.currencyCode === baseCurrency()) return a
  try {
    return a.mul(new Decimal(line.fxRateLocked || '1'))
  } catch {
    return a
  }
}

/** Readable description: system memos are rebuilt in the UI language. */
export function describeEntry(
  entry: Pick<JournalEntry, 'memo' | 'refType' | 'documentNumber'>,
  t: T
): string {
  const kind = refKind(entry.refType)
  if (kind === 'manual' || kind === 'other') return entry.memo || '-'
  // Prefer the backend-resolved document number so a payment row carries
  // its invoice number, not the payment id. `parseMemoDocNumber` stays as
  // a fallback for legacy ref_types the resolver doesn't recognise.
  const number = entry.documentNumber ?? parseMemoDocNumber(entry.memo)
  if (!number) return entry.memo || t(refKindLabelKey(kind))
  return t(isVoidRef(entry.refType) ? 'accounting.memo.void' : 'accounting.memo.doc', {
    kind: t(refKindLabelKey(kind)),
    number,
  })
}

interface JournalRow extends Record<string, unknown> {
  id: string
  tsUtc: number
  description: string
  source: string
  isManual: boolean
  amount: string
  accountsSummary: string
  raw: JournalEntry
}

export interface JournalTabProps {
  entries: readonly JournalEntry[]
  accounts: readonly Account[]
  loading: boolean
  /** `entries` are only the newest ones. */
  hasOlder?: boolean
  loadingOlder?: boolean
  /** Load the entries since this moment, or all of them (null). */
  onLoadOlder?: (fromTs: number | null) => Promise<void>
  onNew: () => void
  onEdit: (entry: JournalEntry) => void
}

export function JournalTab({
  entries,
  accounts,
  loading,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onNew,
  onEdit,
}: JournalTabProps) {
  const t = useT()
  const f = useFormatters()
  const [origin, setOrigin] = useState<string[]>([])
  const [range, setRange] = useState<DateRange>({ from: '', to: '' })
  const [visible, setVisible] = useState<JournalRow[]>([])
  const [selected, setSelected] = useState<JournalEntry | null>(null)

  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts])

  const rows = useMemo<JournalRow[]>(
    () =>
      entries
        .slice()
        .sort((a, b) => compareDays(b.tsUtc, a.tsUtc))
        .map((j) => {
          let debit = new Decimal(0)
          const names: string[] = []
          for (const line of j.lines) {
            debit = debit.plus(lineBase(line.debit, line))
            const acc = accountById.get(line.accountId)
            const label = acc ? `${acc.code} ${acc.name}` : line.accountId
            if (!names.includes(label)) names.push(label)
          }
          const kind = refKind(j.refType)
          const rowDocumentNumber = j.documentNumber ?? parseMemoDocNumber(j.memo)
          return {
            id: j.id,
            tsUtc: j.tsUtc,
            description: describeEntry(j, t),
            source: `${t(refKindLabelKey(kind))} ${rowDocumentNumber ?? ''}`.trim(),
            isManual: kind === 'manual',
            amount: debit.toFixed(),
            accountsSummary:
              names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : ''),
            raw: j,
          }
        }),
    [entries, accountById, t]
  )

  const counts = useMemo(
    () => ({
      manual: rows.filter((r) => r.isManual).length,
      system: rows.filter((r) => !r.isManual).length,
    }),
    [rows]
  )

  const fromTs = dateInputToEpochSeconds(range.from)
  const toTs = dateInputToEpochSeconds(range.to, { endOfDay: true })

  // Days before the oldest loaded entry are fetched when they are asked for.
  // Its own day may not be complete either.
  const oldestTs = entries.at(-1)?.tsUtc ?? null
  const needsFrom = range.from || range.to ? (fromTs ?? 0) : null
  const isRangeOpen =
    hasOlder && needsFrom !== null && oldestTs !== null && compareDays(oldestTs, needsFrom) >= 0
  // Asked once per range: after a failure the notice offers to try again.
  const askedFor = useRef<number | null>(null)
  useEffect(() => {
    if (!isRangeOpen) askedFor.current = null
    else if (!loadingOlder && askedFor.current !== needsFrom) {
      askedFor.current = needsFrom
      void onLoadOlder?.(needsFrom === 0 ? null : needsFrom)
    }
  }, [isRangeOpen, loadingOlder, needsFrom, onLoadOlder])

  const filterFn = useCallback(
    (r: JournalRow) => {
      if (origin.length > 0 && !origin.includes(r.isManual ? 'manual' : 'system')) return false
      if (fromTs !== null && r.tsUtc < fromTs) return false
      if (toTs !== null && r.tsUtc > toTs) return false
      return true
    },
    [origin, fromTs, toTs]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<JournalRow & RowData>()
    return [
      helper.accessor('tsUtc', {
        header: t('accounting.date'),
        size: 120,
        sortFn: (a, b) =>
          compareDays((a.original as JournalRow).tsUtc, (b.original as JournalRow).tsUtc),
        cell: (info) => <DateCell value={info.getValue()} />,
      }),
      helper.accessor('source', {
        header: t('accounting.source'),
        size: 190,
        cell: (info) => {
          const r = info.row.original as JournalRow
          return (
            <JournalRefLink
              refType={r.raw.refType}
              refId={r.raw.refId}
              linkType={r.raw.linkType ?? null}
              linkId={r.raw.linkId ?? null}
              documentNumber={r.raw.documentNumber ?? null}
            />
          )
        },
      }),
      helper.accessor('description', {
        header: t('accounting.description'),
        cell: (info) => <span className="line-clamp-1 text-sm font-medium">{info.getValue()}</span>,
      }),
      helper.accessor('accountsSummary', {
        header: t('accounting.account'),
        cell: (info) => (
          <span className="line-clamp-1 text-xs text-muted-foreground">
            {info.getValue() || '–'}
          </span>
        ),
      }),
      helper.accessor('amount', {
        header: t('accounting.amount'),
        size: 150,
        meta: { numeric: true },
        sortFn: (a, b) => new Decimal(a.original.amount).comparedTo(new Decimal(b.original.amount)),
        cell: (info) => <MoneyCell value={info.getValue()} className="font-semibold" />,
      }),
      helper.display({
        id: 'actions',
        header: () => <span className="sr-only">{t('accounting.actions')}</span>,
        size: 80,
        cell: (info) => {
          const row = info.row.original as JournalRow
          return (
            <div
              role="toolbar"
              className="flex items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              {row.isManual && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-primary"
                  title={t('common.edit')}
                  aria-label={t('common.edit')}
                  data-testid={`accounting-journal-edit-${row.id}`}
                  onClick={() => onEdit(row.raw)}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-primary"
                title={t('common.view')}
                aria-label={t('common.view')}
                data-testid={`accounting-journal-view-${row.id}`}
                onClick={() => setSelected(row.raw)}
              >
                <Eye className="h-3.5 w-3.5" />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [onEdit, t])

  const reportColumns = useMemo<ReportColumn<JournalRow>[]>(
    () => [
      { header: t('accounting.date'), accessor: (r) => f.date(r.tsUtc) },
      { header: t('accounting.source'), accessor: (r) => r.source },
      { header: t('accounting.description'), accessor: (r) => r.description },
      { header: t('accounting.account'), accessor: (r) => r.accountsSummary },
      { header: t('accounting.amountIdr'), accessor: (r) => new Decimal(r.amount).toFixed(2) },
    ],
    [f, t]
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <FilterChips
            options={[
              { value: 'manual', label: t('accounting.origin.manual'), count: counts.manual },
              { value: 'system', label: t('accounting.origin.system'), count: counts.system },
            ]}
            value={origin}
            onChange={setOrigin}
            testId="accounting-journal-origin"
          />
          <DateRangePicker value={range} onChange={setRange} />
        </div>
        <div className="flex items-center gap-2">
          <ReportToolbar<JournalRow>
            tableId="accounting-journal"
            columns={reportColumns}
            data={visible}
          />
          <Button
            type="button"
            onClick={onNew}
            data-testid="accounting-new-entry-button"
            className="gap-1.5"
          >
            <Plus className="h-4 w-4" />
            <span>{t('accounting.newEntry')}</span>
          </Button>
        </div>
      </div>

      {hasOlder && (loadingOlder || needsFrom === null || isRangeOpen) && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
          data-testid="accounting-journal-older"
        >
          <span>
            {loadingOlder
              ? t('accounting.older.loading')
              : t('accounting.older.notice', { count: entries.length })}
          </span>
          {!loadingOlder && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void onLoadOlder?.(null)}
              data-testid="accounting-journal-load-all"
            >
              {t('accounting.older.loadAll')}
            </Button>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col" data-testid="accounting-journal-table">
        <DataTable<JournalRow>
          columns={columns}
          data={rows}
          loading={loading}
          filterFn={filterFn}
          onVisibleRowsChange={setVisible}
          onRowClick={(r) => setSelected(r.raw)}
          ariaLabel={t('accounting.tab.journal')}
          emptyState={t('accounting.emptyJournal')}
          emptyDescription={t('accounting.emptyJournalDesc')}
          emptyAction={{ label: t('accounting.newEntry'), onClick: onNew }}
          filterPlaceholder={t('accounting.filterJournal')}
        />
      </div>

      <JournalDetailDialog
        entry={selected}
        accounts={accountById}
        onClose={() => setSelected(null)}
        onEdit={(e) => {
          setSelected(null)
          onEdit(e)
        }}
      />
    </div>
  )
}

function JournalDetailDialog({
  entry,
  accounts,
  onClose,
  onEdit,
}: {
  entry: JournalEntry | null
  accounts: ReadonlyMap<string, Account>
  onClose: () => void
  onEdit: (entry: JournalEntry) => void
}) {
  const t = useT()
  const f = useFormatters()
  const totals = useMemo(() => {
    let debit = new Decimal(0)
    let credit = new Decimal(0)
    for (const l of entry?.lines ?? []) {
      debit = debit.plus(lineBase(l.debit, l))
      credit = credit.plus(lineBase(l.credit, l))
    }
    return { debit, credit }
  }, [entry])
  const isManual = entry ? refKind(entry.refType) === 'manual' : false

  return (
    <Dialog open={entry !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>{t('accounting.journalDetails')}</span>
            {totals.debit.equals(totals.credit) ? (
              <Badge variant="success" dot>
                {t('accounting.balanced')}
              </Badge>
            ) : (
              <Badge variant="destructive">{t('accounting.difference')}</Badge>
            )}
          </DialogTitle>
          <DialogDescription>{entry ? f.date(entry.tsUtc) : ''}</DialogDescription>
        </DialogHeader>
        {entry && (
          <div className="flex flex-col gap-4" data-testid="accounting-journal-detail">
            <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
              <div className="rounded-md border bg-muted/30 p-3">
                <dt className="text-xs text-muted-foreground">{t('accounting.description')}</dt>
                <dd className="mt-1 break-words font-medium">{describeEntry(entry, t)}</dd>
              </div>
              <div className="rounded-md border bg-muted/30 p-3">
                <dt className="text-xs text-muted-foreground">{t('accounting.source')}</dt>
                <dd className="mt-1">
                  <JournalRefLink
                    refType={entry.refType}
                    refId={entry.refId}
                    linkType={entry.linkType ?? null}
                    linkId={entry.linkId ?? null}
                    documentNumber={entry.documentNumber ?? null}
                  />
                </dd>
              </div>
            </dl>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/40 text-xs text-muted-foreground">
                    <th className="px-3 py-2 text-left font-medium">{t('accounting.account')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('accounting.debit')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('accounting.credit')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {entry.lines.map((line) => {
                    const acc = accounts.get(line.accountId)
                    const d = lineBase(line.debit, line)
                    const c = lineBase(line.credit, line)
                    return (
                      <tr key={line.id}>
                        <td className="px-3 py-2">
                          <span className="font-mono text-xs">{acc?.code ?? '–'}</span>{' '}
                          <span className="font-medium">{acc?.name ?? line.accountId}</span>
                          {line.currencyCode !== baseCurrency() && line.originalAmount && (
                            <span className="block text-[0.6875rem] text-muted-foreground">
                              {f.money(
                                line.originalAmount,
                                line.originalCurrencyCode ?? line.currencyCode
                              )}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {d.isZero() ? '–' : <MoneyCell value={d.toFixed()} />}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {c.isZero() ? '–' : <MoneyCell value={c.toFixed()} />}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t bg-muted/30 font-semibold">
                    <td className="px-3 py-2 text-right text-xs">{t('accounting.total')}</td>
                    <td className="px-3 py-2 text-right">
                      <MoneyCell value={totals.debit.toFixed()} />
                    </td>
                    <td className="px-3 py-2 text-right">
                      <MoneyCell value={totals.credit.toFixed()} />
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
            {!isManual && (
              <p className="text-xs text-muted-foreground">{t('accounting.systemEntryHint')}</p>
            )}
            <DialogFooter className="gap-2">
              {isManual && (
                <Button
                  type="button"
                  variant="outline"
                  className="gap-1.5"
                  onClick={() => onEdit(entry)}
                  data-testid="accounting-journal-detail-edit"
                >
                  <Pencil className="h-3.5 w-3.5" />
                  {t('common.edit')}
                </Button>
              )}
              <Button type="button" onClick={onClose}>
                {t('common.close')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
