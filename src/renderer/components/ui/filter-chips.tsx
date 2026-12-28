/**
 * FilterChips — multi-select toggle chips (typically document statuses)
 * with a leading "Semua" chip that clears the selection.
 *
 * `value` = selected option values; [] means "all". Pair with
 * DataTable's `filterFn`:
 *
 * @example
 * const [statuses, setStatuses] = useState<string[]>([])
 * <FilterChips
 *   options={['draft', 'posted', 'paid', 'overdue'].map((s) => ({ value: s, label: statusLabel(s, t), count: counts[s] }))}
 *   value={statuses}
 *   onChange={setStatuses}
 * />
 * <DataTable filterFn={(r) => statuses.length === 0 || statuses.includes(deriveDisplayStatus(r))} … />
 */
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'

export interface FilterChipOption {
  value: string
  label: string
  /** Optional count badge. */
  count?: number | undefined
}

export interface FilterChipsProps {
  options: readonly FilterChipOption[]
  value: readonly string[]
  onChange: (value: string[]) => void
  /** Label of the clear-all chip (default "Semua"); null hides it. */
  allLabel?: string | null | undefined
  /** Single-select mode: picking a chip replaces the selection. */
  single?: boolean | undefined
  className?: string | undefined
  /** aria-label for the group. */
  ariaLabel?: string | undefined
  /** data-testid root: chips are `${testId}-${value}`, the all chip `${testId}-all`. */
  testId?: string | undefined
}

export function FilterChips({
  options,
  value,
  onChange,
  allLabel,
  single,
  className,
  ariaLabel,
  testId = 'filter-chips',
}: FilterChipsProps) {
  const t = useOptionalT()
  const toggle = (v: string) => {
    if (value.includes(v)) onChange(value.filter((x) => x !== v))
    else onChange(single ? [v] : [...value, v])
  }
  const chipCls = (on: boolean) =>
    cn(
      'inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-[color,background-color,border-color,scale] duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      on
        ? 'border-primary bg-primary/10 text-primary'
        : 'border-border bg-card text-muted-foreground hover:border-primary/30 hover:text-foreground'
    )

  return (
    <fieldset
      className={cn('flex flex-wrap items-center gap-1.5 border-0 p-0', className)}
      aria-label={ariaLabel ?? t('ui.filterChips.label')}
      data-testid={testId}
    >
      {allLabel !== null && (
        <button
          type="button"
          aria-pressed={value.length === 0}
          onClick={() => onChange([])}
          className={chipCls(value.length === 0)}
          data-testid={`${testId}-all`}
        >
          {allLabel ?? t('ui.filterChips.all')}
        </button>
      )}
      {options.map((o) => {
        const on = value.includes(o.value)
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(o.value)}
            className={chipCls(on)}
            data-testid={`${testId}-${o.value}`}
          >
            {o.label}
            {o.count !== undefined && (
              <span className="rounded-full bg-muted px-1.5 text-[0.6875rem] tabular-nums text-muted-foreground">
                {o.count}
              </span>
            )}
          </button>
        )
      })}
    </fieldset>
  )
}
