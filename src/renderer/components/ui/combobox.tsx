/**
 * Combobox — searchable, keyboard-navigable single select built on the
 * Radix Popover (no extra dependency).
 *
 *   - Trigger is a `role="combobox"` button; pass `id` so a `<Field>`
 *     label points at it.
 *   - Typing filters client-side (case/diacritic-insensitive match on
 *     label, description and value). Only the first `maxRendered` (100)
 *     matches are rendered, so 1000s of options stay instant; a footer
 *     tells the user to keep typing.
 *   - ↑/↓ move, Home/End jump, Enter selects, Escape closes.
 *   - `onCreateNew(query)` adds a "+ Tambah baru" footer action (e.g. open
 *     a quick-create customer dialog pre-filled with the typed text).
 *
 * @example
 * <Field label={t('sales.customer')} required>
 *   <Combobox
 *     options={customers.map((c) => ({ value: c.id, label: c.name, description: c.code }))}
 *     value={customerId}
 *     onChange={setCustomerId}
 *     placeholder={t('sales.selectCustomer')}
 *     onCreateNew={(q) => openQuickCreate(q)}
 *   />
 * </Field>
 */
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { Check, ChevronsUpDown, Plus, Search, X } from 'lucide-react'
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react'

export interface ComboboxOption {
  value: string
  label: string
  /** Secondary text (code, NPWP, stock…) shown under the label and searched too. */
  description?: string | undefined
  disabled?: boolean | undefined
}

export interface ComboboxProps {
  options: readonly ComboboxOption[]
  /** Selected value ('' or null = nothing selected). */
  value: string | null | undefined
  /** Called with the picked value ('' when cleared). */
  onChange: (value: string, option: ComboboxOption | null) => void
  placeholder?: string | undefined
  /** Text when no option matches (default "Tidak ada hasil"). */
  emptyText?: string | undefined
  /** Placeholder of the search box (default "Cari…"). */
  searchPlaceholder?: string | undefined
  /** Renders a "+ Tambah baru" footer action; receives the current query. */
  onCreateNew?: ((query: string) => void) | undefined
  /** Label for the create action (default "+ Tambah baru"). */
  createNewLabel?: string | undefined
  /** Show an × button that clears the selection. */
  clearable?: boolean | undefined
  disabled?: boolean | undefined
  /** Max rows rendered at once (default 100). */
  maxRendered?: number | undefined
  /** Trigger id (for `<label htmlFor>`). */
  id?: string | undefined
  className?: string | undefined
  'aria-invalid'?: boolean | 'true' | 'false' | undefined
  'aria-describedby'?: string | undefined
  'aria-required'?: boolean | 'true' | 'false' | undefined
  'aria-label'?: string | undefined
  /** data-testid root: trigger = testId, search = `${testId}-search`, rows = `${testId}-option-${value}`. */
  testId?: string | undefined
}

export const COMBOBOX_MAX_RENDERED = 100

/** Lower-case + strip diacritics, for forgiving matching. */
export function normalizeSearch(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
}

/** Pure filter used by the component (exported for tests). All words must match. */
export function filterOptions(options: readonly ComboboxOption[], query: string): ComboboxOption[] {
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return options.slice()
  return options.filter((o) => {
    const hay = normalizeSearch(`${o.label} ${o.description ?? ''} ${o.value}`)
    return words.every((w) => hay.includes(w))
  })
}

export function Combobox({
  options,
  value,
  onChange,
  placeholder,
  emptyText,
  searchPlaceholder,
  onCreateNew,
  createNewLabel,
  clearable,
  disabled,
  maxRendered = COMBOBOX_MAX_RENDERED,
  id,
  className,
  testId = 'combobox',
  ...aria
}: ComboboxProps) {
  const t = useOptionalT()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const listRef = useRef<HTMLDivElement>(null)

  const selected = useMemo(
    () => (value ? (options.find((o) => o.value === value) ?? null) : null),
    [options, value]
  )
  const matches = useMemo(() => filterOptions(options, query), [options, query])
  const visible = matches.length > maxRendered ? matches.slice(0, maxRendered) : matches

  // Reset the query + highlight the selected row each time the list opens.
  const openList = (next: boolean) => {
    if (disabled) return
    if (next && !open) {
      setQuery('')
      const idx = value ? options.findIndex((o) => o.value === value) : -1
      setActive(idx >= 0 && idx < maxRendered ? idx : 0)
    }
    setOpen(next)
  }

  // Keep the active row in view.
  useEffect(() => {
    if (!open) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [active, open])

  const pick = (opt: ComboboxOption) => {
    if (opt.disabled) return
    onChange(opt.value, opt)
    setOpen(false)
  }

  const move = (delta: number) => {
    if (visible.length === 0) return
    setActive((i) => {
      let next = i
      for (let step = 0; step < visible.length; step++) {
        next = (next + delta + visible.length) % visible.length
        if (!visible[next]?.disabled) return next
      }
      return i
    })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        move(1)
        break
      case 'ArrowUp':
        e.preventDefault()
        move(-1)
        break
      case 'Home':
        e.preventDefault()
        setActive(0)
        break
      case 'End':
        e.preventDefault()
        setActive(Math.max(0, visible.length - 1))
        break
      case 'Enter': {
        e.preventDefault()
        const opt = visible[active]
        if (opt) pick(opt)
        else if (onCreateNew && query.trim()) {
          onCreateNew(query.trim())
          setOpen(false)
        }
        break
      }
      case 'Tab':
        setOpen(false)
        break
    }
  }

  const activeId = visible[active] ? `${listId}-opt-${active}` : undefined

  return (
    <Popover open={open} onOpenChange={openList}>
      <div className={cn('relative w-full', className)}>
        <PopoverTrigger asChild>
          <button
            type="button"
            id={id}
            role="combobox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-haspopup="listbox"
            aria-invalid={aria['aria-invalid']}
            aria-describedby={aria['aria-describedby']}
            aria-required={aria['aria-required']}
            aria-label={aria['aria-label']}
            disabled={disabled}
            data-testid={testId}
            className={cn(
              'flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-card px-3 text-left text-sm shadow-sm transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
              'aria-[invalid=true]:border-destructive',
              clearable && selected && 'pr-14'
            )}
          >
            <span className={cn('truncate', !selected && 'text-muted-foreground')}>
              {selected ? selected.label : (placeholder ?? t('ui.combobox.placeholder'))}
            </span>
            <ChevronsUpDown className="size-4 shrink-0 opacity-50" aria-hidden />
          </button>
        </PopoverTrigger>
        {clearable && selected && !disabled && (
          <button
            type="button"
            onClick={() => onChange('', null)}
            className="absolute right-8 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t('ui.combobox.clear')}
            data-testid={`${testId}-clear`}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] min-w-64 p-0"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement | null)
            ?.querySelector<HTMLInputElement>('input')
            ?.focus()
        }}
      >
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKeyDown}
            aria-label={searchPlaceholder ?? t('ui.combobox.search')}
            placeholder={searchPlaceholder ?? t('ui.combobox.search')}
            aria-controls={listId}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            className="h-9 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            data-testid={`${testId}-search`}
          />
        </div>
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          className="max-h-64 overflow-y-auto p-1"
          data-testid={`${testId}-list`}
        >
          {visible.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              {emptyText ?? t('ui.combobox.empty')}
            </div>
          ) : (
            visible.map((opt, idx) => {
              const isSelected = opt.value === value
              return (
                // biome-ignore lint/a11y/useFocusableInteractive: aria-activedescendant pattern — focus stays in the search input; options are never tab stops.
                // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection is handled on the search input (↑/↓/Enter).
                <div
                  key={opt.value}
                  id={`${listId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={opt.disabled || undefined}
                  data-index={idx}
                  data-active={idx === active ? 'true' : undefined}
                  data-testid={`${testId}-option-${opt.value}`}
                  onMouseMove={() => idx !== active && setActive(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(opt)}
                  className={cn(
                    'flex cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-sm',
                    idx === active && 'bg-accent text-accent-foreground',
                    opt.disabled && 'cursor-not-allowed opacity-50'
                  )}
                >
                  <Check
                    className={cn(
                      'mt-0.5 size-4 shrink-0',
                      isSelected ? 'opacity-100' : 'opacity-0'
                    )}
                    aria-hidden
                  />
                  <div className="min-w-0">
                    <div className="truncate">{opt.label}</div>
                    {opt.description && (
                      <div className="truncate text-xs text-muted-foreground">
                        {opt.description}
                      </div>
                    )}
                  </div>
                </div>
              )
            })
          )}
          {matches.length > visible.length && (
            <div
              className="px-3 py-2 text-center text-xs text-muted-foreground"
              data-testid={`${testId}-truncated`}
            >
              {t('ui.combobox.truncated', { shown: visible.length, total: matches.length })}
            </div>
          )}
        </div>
        {onCreateNew && (
          <div className="border-t p-1">
            <button
              type="button"
              onClick={() => {
                onCreateNew(query.trim())
                setOpen(false)
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm font-medium text-primary hover:bg-accent"
              data-testid={`${testId}-create`}
            >
              <Plus className="size-4" aria-hidden />
              {createNewLabel ?? t('ui.combobox.createNew')}
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
