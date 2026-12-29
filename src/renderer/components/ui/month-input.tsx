/**
 * MonthInput — a month as `YYYY-MM`.
 *
 * WebView2 has a month picker. The macOS web view has none and would show a
 * plain text box, so there the month and the year are two lists.
 */

import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { LOCALE_TAGS } from '@shared/locales'
import type { InputHTMLAttributes } from 'react'
import { Input } from './input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './select'

export interface MonthInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> {
  value: string
  onValueChange: (month: string) => void
  'data-testid'?: string
}

/** A browser without the picker reads the type back as `text`. */
export function hasMonthPicker(): boolean {
  const input = document.createElement('input')
  input.setAttribute('type', 'month')
  return input.type === 'month'
}

export function MonthInput({ value, onValueChange, ...props }: MonthInputProps) {
  if (!hasMonthPicker())
    return <MonthLists value={value} onValueChange={onValueChange} {...props} />
  return (
    <Input type="month" value={value} onChange={(e) => onValueChange(e.target.value)} {...props} />
  )
}

function MonthLists({
  value,
  onValueChange,
  id,
  className,
  disabled,
  'aria-label': label,
  'data-testid': testId,
}: MonthInputProps) {
  const t = useT()
  const { locale } = useLocale()
  const thisYear = new Date().getFullYear()
  const [, year = String(thisYear), month = ''] = /^(\d{4})-(\d{2})$/.exec(value) ?? []
  const name = new Intl.DateTimeFormat(LOCALE_TAGS[locale], { month: 'long', timeZone: 'UTC' })
  const first = Math.min(thisYear - 10, Number(year))
  const last = Math.max(thisYear + 5, Number(year))
  const named = (part: string) => (label ? `${label}: ${part}` : part)

  return (
    <div className={cn('flex gap-1', className, 'w-full min-w-60')}>
      <Select
        value={month}
        onValueChange={(next) => onValueChange(`${year}-${next}`)}
        disabled={disabled ?? false}
      >
        <SelectTrigger id={id} aria-label={named(t('hr.field.month'))} data-testid={testId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0')).map((option, i) => (
            <SelectItem key={option} value={option}>
              {name.format(Date.UTC(2000, i, 1))}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={year}
        onValueChange={(next) => onValueChange(`${next}-${month || '01'}`)}
        disabled={disabled ?? false}
      >
        <SelectTrigger
          className="w-24 shrink-0"
          aria-label={named(t('hr.field.year'))}
          data-testid={testId && `${testId}-year`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Array.from({ length: last - first + 1 }, (_, i) => String(last - i)).map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
