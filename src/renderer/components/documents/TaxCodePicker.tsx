/**
 * TaxCodePicker — shared tax-code select for document lines (design D5).
 *
 * Loads `taxes:list` once per renderer session (module cache), offers the
 * active, non-withholding codes matching the document side, and exposes
 * the chosen code id. An empty id means "no code".
 */
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import type { TaxCodeInfo, TaxDefaultsInfo } from '@shared/ipc-modules/global'
import { Percent } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { LineDraft } from './lineItems'

export type TaxCodeSide = 'sales' | 'purchase'

export interface TaxCodeList {
  taxCodes: TaxCodeInfo[]
  defaults: TaxDefaultsInfo
}

const EMPTY_DEFAULTS: TaxDefaultsInfo = { salesCodeId: null, purchaseCodeId: null }
const NONE_VALUE = '__none__'

let cached: TaxCodeList | null = null
let inflight: Promise<TaxCodeList | null> | null = null

/** Last loaded tax-code list (for synchronous default lookups). */
export function getCachedTaxCodes(): TaxCodeList | null {
  return cached
}

/** Load all tax codes once; a failed load resolves to null. */
export function loadTaxCodes(): Promise<TaxCodeList | null> {
  if (cached) return Promise.resolve(cached)
  if (inflight) return inflight
  inflight = (async () => {
    try {
      if (typeof window === 'undefined' || !window.api || typeof window.api.call !== 'function') {
        return null
      }
      const res = await window.api.call('taxes:list', {})
      if (!res.ok) return null
      cached = { taxCodes: res.taxCodes, defaults: res.defaults }
      return cached
    } catch {
      return null
    } finally {
      inflight = null
    }
  })()
  return inflight
}

export interface TaxCodesState {
  taxCodes: TaxCodeInfo[]
  defaults: TaxDefaultsInfo
  loading: boolean
}

/** React binding to the cached tax-code list. */
export function useTaxCodes(): TaxCodesState {
  const [list, setList] = useState<TaxCodeList | null>(cached)
  const [loading, setLoading] = useState(cached === null)

  useEffect(() => {
    if (cached) {
      setList(cached)
      setLoading(false)
      return
    }
    let cancelled = false
    void loadTaxCodes().then((result) => {
      if (cancelled) return
      setList(result)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [])

  return {
    taxCodes: list?.taxCodes ?? [],
    defaults: list?.defaults ?? EMPTY_DEFAULTS,
    loading,
  }
}

/** Codes offered for one side: active, non-withholding, matching kind. */
export function taxCodesForSide(
  taxCodes: readonly TaxCodeInfo[],
  side: TaxCodeSide
): TaxCodeInfo[] {
  return taxCodes.filter(
    (c) => c.isActive && !c.isWithholding && (c.kind === side || c.kind === 'both')
  )
}

/** The configured default code for a side, when it is offered for that side. */
export function defaultTaxCodeIdForSide(
  taxCodes: readonly TaxCodeInfo[],
  defaults: TaxDefaultsInfo,
  side: TaxCodeSide
): string {
  const id = side === 'sales' ? defaults.salesCodeId : defaults.purchaseCodeId
  if (!id) return ''
  return taxCodesForSide(taxCodes, side).some((c) => c.id === id) ? id : ''
}

/** Find a code by id in a code list. */
export function findTaxCode(
  taxCodes: readonly TaxCodeInfo[],
  id: string | undefined
): TaxCodeInfo | undefined {
  if (!id) return undefined
  return taxCodes.find((c) => c.id === id)
}

/** Apply the side's default code to untouched new lines (`taxCodeId` undefined). */
export function applyDefaultTaxCode(
  lines: readonly LineDraft[],
  defaultId: string,
  defaultRate?: string | undefined
): LineDraft[] {
  if (!defaultId) return lines.slice()
  let changed = false
  const next = lines.map((l) => {
    if (l.taxCodeId !== undefined) return l
    changed = true
    return {
      ...l,
      taxCodeId: defaultId,
      ...(defaultRate ? { taxRate: defaultRate } : {}),
    }
  })
  return changed ? next : lines.slice()
}

export interface TaxCodePickerProps {
  side: TaxCodeSide
  value?: string | undefined
  onChange: (taxCodeId: string) => void
  disabled?: boolean | undefined
  id?: string | undefined
  ariaLabel?: string | undefined
  testId?: string | undefined
  className?: string | undefined
}

export function TaxCodePicker({
  side,
  value,
  onChange,
  disabled,
  id,
  ariaLabel,
  testId = 'tax-code-picker',
  className,
}: TaxCodePickerProps) {
  const t = useT()
  const { taxCodes } = useTaxCodes()
  const codes = taxCodesForSide(taxCodes, side)
  const selected = value && codes.some((c) => c.id === value) ? value : ''

  return (
    <Select
      value={selected || NONE_VALUE}
      onValueChange={(v) => onChange(v === NONE_VALUE ? '' : v)}
      disabled={disabled ?? false}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel ?? t('documents.taxCode')}
        className={className}
        data-testid={testId}
      >
        <span className="!flex min-w-0 items-center gap-1.5">
          <Percent className="h-3.5 w-3.5 shrink-0 opacity-50" aria-hidden />
          <SelectValue placeholder={t('documents.taxCodeNone')} />
        </span>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE_VALUE} data-testid={`${testId}-option-none`}>
          {t('documents.taxCodeNone')}
        </SelectItem>
        {codes.map((c) => (
          <SelectItem key={c.id} value={c.id} data-testid={`${testId}-option-${c.id}`}>
            {`${c.code} · ${c.name} (${c.rate}%)`}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
