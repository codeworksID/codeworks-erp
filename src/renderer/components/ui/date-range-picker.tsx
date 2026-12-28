/**
 * DateRangePicker — two LOCAL `<input type="date">` fields plus quick
 * presets: Hari ini · 7 hari · Bulan ini · Bulan lalu · Tahun ini.
 *
 * Value is `{ from, to }` as "YYYY-MM-DD" strings ('' = open end). Convert
 * for IPC with `dateInputToEpochSeconds(from)` and
 * `dateInputToEpochSeconds(to, { endOfDay: true })` from lib/format.
 *
 * @example
 * const [range, setRange] = useState<DateRange>(() => computeDatePreset('thisMonth'))
 * <DateRangePicker value={range} onChange={setRange} />
 */
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { toDateInputValue } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'

export interface DateRange {
  /** "YYYY-MM-DD" or '' */
  from: string
  /** "YYYY-MM-DD" or '' */
  to: string
}

export const DATE_PRESETS = ['today', 'last7', 'thisMonth', 'lastMonth', 'thisYear'] as const
export type DatePresetId = (typeof DATE_PRESETS)[number]

/** Dropdown values that are not presets. */
const ANY = 'any'
const CUSTOM = 'custom'

/** Compute a preset range relative to `now` (local calendar days, inclusive). */
export function computeDatePreset(id: DatePresetId, now: Date = new Date()): DateRange {
  const y = now.getFullYear()
  const m = now.getMonth()
  const d = now.getDate()
  const day = (yy: number, mm: number, dd: number) => toDateInputValue(new Date(yy, mm, dd))
  switch (id) {
    case 'today':
      return { from: day(y, m, d), to: day(y, m, d) }
    case 'last7':
      return { from: day(y, m, d - 6), to: day(y, m, d) }
    case 'thisMonth':
      return { from: day(y, m, 1), to: day(y, m + 1, 0) }
    case 'lastMonth':
      return { from: day(y, m - 1, 1), to: day(y, m, 0) }
    case 'thisYear':
      return { from: day(y, 0, 1), to: day(y, 11, 31) }
  }
}

/** Which preset (if any) exactly matches `range`. */
export function matchDatePreset(range: DateRange, now: Date = new Date()): DatePresetId | null {
  for (const id of DATE_PRESETS) {
    const p = computeDatePreset(id, now)
    if (p.from === range.from && p.to === range.to) return id
  }
  return null
}

export interface DateRangePickerProps {
  value: DateRange
  onChange: (range: DateRange) => void
  /** Presets to show (default all five; [] hides them). */
  presets?: readonly DatePresetId[] | undefined
  /** Presets in one dropdown instead of a row of buttons (list toolbars). */
  compact?: boolean | undefined
  /** "Today" reference for presets (tests). */
  now?: Date | undefined
  disabled?: boolean | undefined
  className?: string | undefined
  /** data-testid root: `${testId}-from`, `${testId}-to`, `${testId}-preset-${id}`. */
  testId?: string | undefined
}

export function DateRangePicker({
  value,
  onChange,
  presets = DATE_PRESETS,
  compact = false,
  now,
  disabled,
  className,
  testId = 'date-range',
}: DateRangePickerProps) {
  const t = useOptionalT()
  const activePreset = matchDatePreset(value, now)
  const inputCls =
    'h-8 rounded-md border border-input bg-card px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'

  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)} data-testid={testId}>
      {compact && presets.length > 0 && (
        <Select
          value={activePreset ?? (value.from || value.to ? CUSTOM : ANY)}
          onValueChange={(id) => {
            if (id === ANY) onChange({ from: '', to: '' })
            else if (id !== CUSTOM) onChange(computeDatePreset(id as DatePresetId, now))
          }}
          disabled={disabled ?? false}
        >
          <SelectTrigger
            className="h-8 w-36"
            aria-label={t('ui.dateRange.period')}
            data-testid={`${testId}-presets`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('ui.dateRange.anyDate')}</SelectItem>
            {presets.map((id) => (
              <SelectItem key={id} value={id} data-testid={`${testId}-preset-${id}`}>
                {t(`ui.dateRange.preset.${id}`)}
              </SelectItem>
            ))}
            {/* Dates typed by hand: shown as the current choice only. */}
            {!activePreset && (value.from || value.to) && (
              <SelectItem value={CUSTOM}>{t('ui.dateRange.custom')}</SelectItem>
            )}
          </SelectContent>
        </Select>
      )}
      <div className="flex items-center gap-1.5">
        <input
          type="date"
          value={value.from}
          max={value.to || undefined}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, from: e.target.value })}
          aria-label={t('ui.dateRange.from')}
          className={inputCls}
          data-testid={`${testId}-from`}
        />
        <span className="text-xs text-muted-foreground" aria-hidden>
          –
        </span>
        <input
          type="date"
          value={value.to}
          min={value.from || undefined}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, to: e.target.value })}
          aria-label={t('ui.dateRange.to')}
          className={inputCls}
          data-testid={`${testId}-to`}
        />
      </div>
      {!compact && presets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {presets.map((id) => (
            <button
              key={id}
              type="button"
              disabled={disabled}
              aria-pressed={activePreset === id}
              onClick={() => onChange(computeDatePreset(id, now))}
              className={cn(
                'h-7 rounded-md border px-2 text-xs font-medium transition-colors disabled:opacity-50',
                activePreset === id
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground'
              )}
              data-testid={`${testId}-preset-${id}`}
            >
              {t(`ui.dateRange.preset.${id}`)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
