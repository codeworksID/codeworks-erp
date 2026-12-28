/**
 * MoneyInput — amount field that shows "1.500.000" when idle and the raw
 * number ("1500000") while focused.
 *
 *   - `value` / `onChange` speak canonical decimal strings ("1500000.5");
 *     '' means empty. Never JS numbers.
 *   - Accepts what people type: "1.500.000", "1500000", "1.500.000,50",
 *     "1,500,000.50", "Rp 1.500" (see `parseMoneyInput`).
 *   - `onChange` fires while typing whenever the text parses; invalid text
 *     is kept on screen until blur, then reverts to the last valid value.
 *   - Focusing selects the whole amount, so typing replaces it (the raw
 *     text swapped in on focus would otherwise drop the selection and
 *     typed digits would append).
 *   - Optional currency adornment on the left ("Rp" for IDR); "base" is
 *     the company's own currency.
 *   - Every other `<input>` prop (id, aria-*, disabled, placeholder,
 *     data-testid…) is forwarded, so it drops into `<Field>`.
 *
 * @example
 * <Field label={t('sales.unitPrice')}>
 *   <MoneyInput value={line.unitPrice} onChange={(v) => setLine({ ...line, unitPrice: v })} currency="base" />
 * </Field>
 */
import { separators, toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useBaseCurrency } from '@renderer/state/Region'
import {
  forwardRef,
  type InputHTMLAttributes,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

export interface MoneyInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> {
  /** Canonical decimal string ('' = empty). */
  value: string | null | undefined
  /** Receives the canonical decimal string ('' when cleared). */
  onChange: (value: string) => void
  /** Prefix: "Rp" for IDR, the code otherwise, "base" for the company's currency. */
  currency?: string | undefined
  /** Disallow negative amounts (default true). */
  allowNegative?: boolean | undefined
}

export const MoneyInput = forwardRef<HTMLInputElement, MoneyInputProps>(
  (
    {
      value,
      onChange,
      currency: currencyProp,
      allowNegative = false,
      className,
      onFocus,
      onBlur,
      ...rest
    },
    ref
  ) => {
    const f = useFormatters()
    const base = useBaseCurrency()
    const currency = (currencyProp === 'base' ? base : currencyProp)?.toUpperCase()
    const [draft, setDraft] = useState<string | null>(null)
    const inputRef = useRef<HTMLInputElement | null>(null)
    const selectAfterSwap = useRef(false)
    const setRefs = useCallback(
      (el: HTMLInputElement | null) => {
        inputRef.current = el
        if (typeof ref === 'function') ref(el)
        else if (ref) ref.current = el
      },
      [ref]
    )

    // Runs after the focus swap has rendered the raw text.
    useLayoutEffect(() => {
      if (!selectAfterSwap.current) return
      selectAfterSwap.current = false
      const el = inputRef.current
      if (el && el.ownerDocument.activeElement === el) el.select()
    })
    const canonical = value ?? ''
    const decimalSep = separators(f.locale).decimal

    const idleText = canonical === '' ? '' : f.amount(canonical)
    const rawText =
      canonical === '' ? '' : toDecimalSafe(canonical).toFixed().replace('.', decimalSep)
    const shown = draft ?? idleText

    const accept = (parsed: string | null): parsed is string =>
      parsed !== null && (allowNegative || !parsed.startsWith('-'))

    return (
      <div className={cn('relative w-full', className)}>
        {currency && (
          <span
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground"
            aria-hidden
          >
            {currency === 'IDR' ? 'Rp' : currency}
          </span>
        )}
        <input
          ref={setRefs}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          {...rest}
          value={shown}
          onFocus={(e) => {
            selectAfterSwap.current = true
            setDraft(rawText)
            onFocus?.(e)
          }}
          onChange={(e) => {
            const text = e.target.value
            setDraft(text)
            if (text.trim() === '') {
              if (canonical !== '') onChange('')
              return
            }
            const parsed = f.parseMoney(text)
            if (accept(parsed) && parsed !== canonical) onChange(parsed)
          }}
          onBlur={(e) => {
            const text = draft ?? ''
            const parsed = text.trim() === '' ? '' : f.parseMoney(text)
            if (parsed === '' && canonical !== '') onChange('')
            else if (accept(parsed) && parsed !== canonical) onChange(parsed)
            setDraft(null)
            onBlur?.(e)
          }}
          className={cn(
            'flex h-9 w-full rounded-md border border-input bg-card px-3 py-1 text-right text-sm tabular-nums shadow-2xs transition-[border-color,box-shadow] duration-150 placeholder:text-muted-foreground hover:border-primary/35',
            'focus-visible:outline-none focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary/15 disabled:cursor-not-allowed disabled:opacity-50',
            'aria-[invalid=true]:border-destructive',
            currency && (currency === 'IDR' ? 'pl-9' : 'pl-12')
          )}
        />
      </div>
    )
  }
)
MoneyInput.displayName = 'MoneyInput'
