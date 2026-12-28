/**
 * Shared form/detail primitives for the module pages.
 *
 * `Field` — label + control + optional hint/error, accessibly linked:
 *   - the label's `htmlFor` points at the control's `id` (generated with
 *     `useId` unless you pass `id`);
 *   - a single element child gets `id`, `aria-invalid` and
 *     `aria-describedby` injected (props already set on the child win);
 *   - for composite children pass a render function:
 *       <Field label="Pelanggan">{(p) => <Combobox {...p} … />}</Field>
 *   - `required` shows a red asterisk (screen readers get "wajib");
 *   - `error` = true only colours the label (legacy); a string also renders
 *     the message under the control with role="alert".
 *
 * `MoneyCell` / `QtyCell` / `DateCell` — read-only display cells that format
 * via `lib/format` with the current locale. Money and quantities are
 * right-aligned and tabular so columns line up.
 */
import { Label } from '@renderer/components/ui/label'
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { type DateLike, type NumberLike, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { baseCurrency } from '@renderer/state/Region'
import {
  Children,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useId,
} from 'react'

/** Props a Field hands to its control. */
export interface FieldControlProps {
  id: string
  'aria-invalid'?: true | undefined
  'aria-describedby'?: string | undefined
  'aria-required'?: true | undefined
}

export interface FieldProps {
  label: ReactNode
  /** true → red label; string → red label + message under the control. */
  error?: boolean | string | null | undefined
  /** Helper text under the control (hidden while an error message shows). */
  hint?: ReactNode
  /** Shows the required marker and sets aria-required on the control. */
  required?: boolean | undefined
  /** Control id (generated when omitted). */
  id?: string | undefined
  children: ReactNode | ((control: FieldControlProps) => ReactNode)
  className?: string | undefined
}

export function Field({ label, error, hint, required, id, children, className }: FieldProps) {
  const t = useOptionalT()
  const autoId = useId()
  // An id already set on a single element child is reused so the label still points at it.
  const childId =
    typeof children !== 'function' && isValidElement(children)
      ? (children.props as { id?: unknown }).id
      : undefined
  const controlId = id ?? (typeof childId === 'string' && childId ? childId : `field-${autoId}`)
  const errorText = typeof error === 'string' && error.trim() !== '' ? error : null
  const hasError = error === true || errorText !== null
  const errorId = `${controlId}-error`
  const hintId = `${controlId}-hint`
  const describedBy = errorText ? errorId : hint ? hintId : undefined

  const control: FieldControlProps = {
    id: controlId,
    'aria-invalid': hasError ? true : undefined,
    'aria-describedby': describedBy,
    'aria-required': required ? true : undefined,
  }

  let body: ReactNode
  if (typeof children === 'function') {
    body = children(control)
  } else if (Children.count(children) === 1 && isValidElement(children)) {
    const child = children as ReactElement<Record<string, unknown>>
    const injected: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(control)) {
      if (v !== undefined && child.props[k] === undefined) injected[k] = v
    }
    body = cloneElement(child, injected)
  } else {
    body = children
  }

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <Label htmlFor={controlId} className={cn(hasError && 'text-destructive')}>
        {label}
        {required && (
          <>
            <span className="ml-0.5 text-destructive" aria-hidden>
              *
            </span>
            <span className="sr-only"> ({t('ui.required')})</span>
          </>
        )}
      </Label>
      {body}
      {errorText ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {errorText}
        </p>
      ) : hint ? (
        <p id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

/** Stable id for the "selected row" sentinel that the renderer tests pin to. */
export const SELECTED_ID_TESTID = 'page-selected-id'

const NUMERIC_CELL = 'block w-full text-right tabular-nums'

/**
 * Money display: "Rp 1.500.000" / "USD 1.234,56" (locale grouping),
 * right-aligned + tabular. null/undefined/'' → "—".
 */
export function MoneyCell({
  value,
  currency = baseCurrency(),
  className,
}: {
  value: NumberLike
  currency?: string | undefined
  className?: string | undefined
}) {
  const f = useFormatters()
  const empty = value === null || value === undefined || value === ''
  return (
    <span className={cn(NUMERIC_CELL, className)} data-testid="money-cell">
      {empty ? '–' : f.money(value, currency)}
    </span>
  )
}

/** Quantity display with trailing zeros stripped ("30.0000" → "30"), right-aligned. */
export function QtyCell({
  value,
  unit,
  className,
}: {
  value: NumberLike
  /** Optional unit suffix ("pcs", "kg"). */
  unit?: string | undefined
  className?: string | undefined
}) {
  const f = useFormatters()
  const empty = value === null || value === undefined || value === ''
  return (
    <span className={cn(NUMERIC_CELL, className)} data-testid="qty-cell">
      {empty ? '–' : f.qty(value)}
      {!empty && unit ? (
        <>
          {' '}
          <span className="text-muted-foreground">{unit}</span>
        </>
      ) : null}
    </span>
  )
}

/** Date display ("12 Okt 2026"); `withTime` adds "14:05". Empty/invalid → "—". */
export function DateCell({
  value,
  withTime,
  className,
}: {
  value: DateLike
  withTime?: boolean | undefined
  className?: string | undefined
}) {
  const f = useFormatters()
  const text = withTime ? f.dateTime(value) : f.date(value)
  return (
    <span className={cn('whitespace-nowrap tabular-nums', className)} data-testid="date-cell">
      {text || '–'}
    </span>
  )
}
