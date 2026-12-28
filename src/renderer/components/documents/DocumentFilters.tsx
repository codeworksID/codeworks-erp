/**
 * DocumentFilters — the filters of every document list. Pass
 * it to DataTable's `filters`, so the list has a single toolbar:
 * status chips (with counts) · party Combobox · period · optional
 * "Jatuh tempo" quick toggle · reset. Search lives in the DataTable.
 *
 * State is a plain `DocumentFilterState`; `matchesDocumentFilters()` is the
 * pure predicate to feed DataTable's `filterFn`, and `countByStatus()`
 * builds the chip counts.
 *
 * @example
 * const [filters, setFilters] = useState(EMPTY_DOCUMENT_FILTERS)
 * <DataTable filterFn={(r) => matchesDocumentFilters(r, filters)}
 *   filters={<DocumentFilters value={filters} onChange={setFilters}
 *     partyKind="customer" parties={customers} statusOptions={opts} showOverdue />} … />
 */
import { Button } from '@renderer/components/ui/button'
import { type DateRange, DateRangePicker } from '@renderer/components/ui/date-range-picker'
import { type FilterChipOption, FilterChips } from '@renderer/components/ui/filter-chips'
import { useT } from '@renderer/i18n/LocaleProvider'
import { fromDateInputValue, toDate } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { AlarmClock, RotateCcw } from 'lucide-react'
import type { ReactNode } from 'react'
import type { PartyKind } from './constants'
import { type Party, PartyCombobox } from './PartyCombobox'

export interface DocumentFilterState {
  /** Selected (display) statuses; [] = all. */
  statuses: string[]
  /** Party id; '' = all. */
  partyId: string
  /** Document date range ('YYYY-MM-DD' strings; '' = open). */
  range: DateRange
  /** Only posted documents with a balance past their due date. */
  overdueOnly: boolean
}

export const EMPTY_DOCUMENT_FILTERS: DocumentFilterState = {
  statuses: [],
  partyId: '',
  range: { from: '', to: '' },
  overdueOnly: false,
}

/** What a row must expose for `matchesDocumentFilters`. */
export interface FilterableDocument {
  /** Display status (use deriveDisplayStatus for invoices/bills). */
  displayStatus: string
  partyId: string
  /** Document date (epoch seconds / Date / 'YYYY-MM-DD'). */
  date: number | string | Date | null | undefined
  /** True when posted, unpaid balance > 0 and past due. */
  isOverdue?: boolean | undefined
}

/** Pure predicate for DataTable `filterFn`. */
export function matchesDocumentFilters(row: FilterableDocument, f: DocumentFilterState): boolean {
  if (f.statuses.length > 0 && !f.statuses.includes(row.displayStatus)) return false
  if (f.partyId && row.partyId !== f.partyId) return false
  if (f.overdueOnly && !row.isOverdue) return false
  if (f.range.from || f.range.to) {
    const d = toDate(row.date)
    if (!d) return false
    const from = fromDateInputValue(f.range.from)
    const to = fromDateInputValue(f.range.to, { endOfDay: true })
    if (from && d < from) return false
    if (to && d > to) return false
  }
  return true
}

/** Count rows per display status (for chip badges). */
export function countByStatus(rows: readonly { displayStatus: string }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[r.displayStatus] = (out[r.displayStatus] ?? 0) + 1
  return out
}

/** True when any filter differs from EMPTY_DOCUMENT_FILTERS. */
export function hasActiveFilters(f: DocumentFilterState): boolean {
  return (
    f.statuses.length > 0 ||
    f.partyId !== '' ||
    f.overdueOnly ||
    f.range.from !== '' ||
    f.range.to !== ''
  )
}

export interface DocumentFiltersProps {
  value: DocumentFilterState
  onChange: (next: DocumentFilterState) => void
  statusOptions: readonly FilterChipOption[]
  partyKind: PartyKind
  parties: readonly Party[]
  /** Show the "Jatuh tempo" quick toggle (invoices / bills). */
  showOverdue?: boolean | undefined
  /** Extra controls (e.g. an active aging-bucket chip) rendered at the end. */
  extra?: ReactNode
  /** Called by "Reset" in addition to clearing the state (clear your extra filters). */
  onReset?: (() => void) | undefined
  className?: string | undefined
  /** testId root: `${t}-status`, `${t}-party`, `${t}-range`, `${t}-overdue`, `${t}-reset`. */
  testId?: string | undefined
}

export function DocumentFilters({
  value,
  onChange,
  statusOptions,
  partyKind,
  parties,
  showOverdue,
  extra,
  onReset,
  className,
  testId = 'document-filters',
}: DocumentFiltersProps) {
  const t = useT()
  const active = hasActiveFilters(value)
  return (
    <div className={cn('flex flex-col gap-2', className)} data-testid={testId}>
      <FilterChips
        options={statusOptions}
        value={value.statuses}
        onChange={(statuses) => onChange({ ...value, statuses })}
        ariaLabel={t('documents.filters.status')}
        testId={`${testId}-status`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-52 [&_[role=combobox]]:h-8">
          <PartyCombobox
            kind={partyKind}
            parties={parties}
            value={value.partyId}
            onChange={(partyId) => onChange({ ...value, partyId })}
            clearable
            allowCreate={false}
            placeholder={
              partyKind === 'customer'
                ? t('documents.filters.allCustomers')
                : t('documents.filters.allSuppliers')
            }
            aria-label={
              partyKind === 'customer' ? t('documents.customer') : t('documents.supplier')
            }
            testId={`${testId}-party`}
          />
        </div>
        <DateRangePicker
          value={value.range}
          onChange={(range) => onChange({ ...value, range })}
          compact
          testId={`${testId}-range`}
        />
        {showOverdue && (
          <Button
            type="button"
            size="sm"
            variant={value.overdueOnly ? 'destructive' : 'outline'}
            aria-pressed={value.overdueOnly}
            className="h-8 gap-1.5"
            onClick={() => onChange({ ...value, overdueOnly: !value.overdueOnly })}
            data-testid={`${testId}-overdue`}
          >
            <AlarmClock className="h-3.5 w-3.5" />
            {t('documents.filters.overdueOnly')}
          </Button>
        )}
        {extra}
        {(active || Boolean(extra)) && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 gap-1.5 text-muted-foreground"
            onClick={() => {
              onChange(EMPTY_DOCUMENT_FILTERS)
              onReset?.()
            }}
            data-testid={`${testId}-reset`}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t('documents.filters.reset')}
          </Button>
        )}
      </div>
    </div>
  )
}
