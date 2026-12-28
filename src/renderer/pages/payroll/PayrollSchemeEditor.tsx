/**
 * PayrollSchemeEditor — generic payroll scheme editor (plan todo 16, D7).
 * Rendered in the payroll settings only when `payroll:getScheme` reports
 * `mode: 'generic'`.
 */

import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import type { PayrollScheme } from '@shared/ipc-modules/payroll'
import { Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'

type SchemeItem = PayrollScheme['items'][number]
type SchemeBracket = PayrollScheme['incomeTax']['brackets'][number]
type EditableItem = SchemeItem & { key: string }
type EditableBracket = SchemeBracket & { key: string }
type EditableScheme = Omit<PayrollScheme, 'items' | 'incomeTax'> & {
  items: EditableItem[]
  incomeTax: Omit<PayrollScheme['incomeTax'], 'brackets'> & { brackets: EditableBracket[] }
}

let keySequence = 0
function newKey(): string {
  keySequence += 1
  return `scheme-${keySequence}`
}

function withKeys(scheme: PayrollScheme): EditableScheme {
  return {
    ...scheme,
    items: scheme.items.map((item) => ({ ...item, key: newKey() })),
    incomeTax: {
      ...scheme.incomeTax,
      brackets: scheme.incomeTax.brackets.map((bracket) => ({ ...bracket, key: newKey() })),
    },
  }
}

function withoutKeys(scheme: EditableScheme): PayrollScheme {
  return {
    ...scheme,
    items: scheme.items.map((item) => {
      const { key, ...rest } = item
      void key
      return rest
    }),
    incomeTax: {
      ...scheme.incomeTax,
      brackets: scheme.incomeTax.brackets.map((bracket) => {
        const { key, ...rest } = bracket
        void key
        return rest
      }),
    },
  }
}

const EMPTY_ITEM: SchemeItem = {
  code: '',
  name: '',
  kind: 'earning',
  calc: 'percent',
  rate: '0',
  amount: null,
  base: 'wage',
  cap: null,
  preTax: false,
}

const EMPTY_BRACKET: SchemeBracket = { upTo: null, rate: '0' }

export function PayrollSchemeEditor() {
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  const [mode, setMode] = useState<'ID' | 'generic' | null>(null)
  const [scheme, setScheme] = useState<EditableScheme | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.call('payroll:getScheme', {})
        if (cancelled || !res.ok) return
        setMode(res.mode)
        setScheme(withKeys(res.scheme))
      } catch {
        // Channel unavailable in isolated tests.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (mode !== 'generic' || scheme === null) return null

  function updateItem(index: number, patch: Partial<SchemeItem>) {
    if (!scheme) return
    const items = scheme.items.map((item, i) => (i === index ? { ...item, ...patch } : item))
    setScheme({ ...scheme, items })
  }

  function updateBracket(index: number, patch: Partial<SchemeBracket>) {
    if (!scheme) return
    const brackets = scheme.incomeTax.brackets.map((bracket, i) =>
      i === index ? { ...bracket, ...patch } : bracket
    )
    setScheme({ ...scheme, incomeTax: { ...scheme.incomeTax, brackets } })
  }

  async function onSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!scheme || busy) return
    setBusy(true)
    setError(null)
    try {
      const payload: PayrollScheme = {
        ...withoutKeys(scheme),
        items: scheme.items.map((item) => ({
          ...item,
          code: item.code.trim(),
          name: item.name.trim(),
          rate: item.calc === 'percent' ? (item.rate ?? '0') : null,
          amount: item.calc === 'fixed' ? (item.amount ?? '0') : null,
          cap: item.cap && item.cap.trim() !== '' ? item.cap.trim() : null,
        })),
        incomeTax: {
          ...scheme.incomeTax,
          brackets: scheme.incomeTax.brackets.map((bracket) => ({
            ...bracket,
            upTo: bracket.upTo && bracket.upTo.trim() !== '' ? bracket.upTo.trim() : null,
          })),
        },
      }
      const res = await window.api.call('payroll:setScheme', { scheme: payload })
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      setScheme(withKeys(res.scheme))
      toast?.({ title: t('payroll.scheme.saved') })
    } catch {
      setError(t('payroll.scheme.title'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card data-testid="payroll-scheme-editor">
      <CardHeader>
        <CardTitle>{t('payroll.scheme.title')}</CardTitle>
        <CardDescription>{t('payroll.scheme.desc')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSave} className="grid gap-5">
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="grid gap-1.5">
              <Label htmlFor="scheme-work-days">{t('payroll.scheme.workDays')}</Label>
              <Input
                id="scheme-work-days"
                data-testid="scheme-work-days"
                value={scheme.workDaysPerMonth}
                onChange={(e) => setScheme({ ...scheme, workDaysPerMonth: e.target.value })}
                inputMode="decimal"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="scheme-overtime-divisor">{t('payroll.scheme.overtimeDivisor')}</Label>
              <Input
                id="scheme-overtime-divisor"
                data-testid="scheme-overtime-divisor"
                value={scheme.overtimeDivisor}
                onChange={(e) => setScheme({ ...scheme, overtimeDivisor: e.target.value })}
                inputMode="decimal"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="scheme-overtime-multiplier">
                {t('payroll.scheme.overtimeMultiplier')}
              </Label>
              <Input
                id="scheme-overtime-multiplier"
                data-testid="scheme-overtime-multiplier"
                value={scheme.overtimeMultiplier}
                onChange={(e) => setScheme({ ...scheme, overtimeMultiplier: e.target.value })}
                inputMode="decimal"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="scheme-restday-multiplier">
                {t('payroll.scheme.restdayMultiplier')}
              </Label>
              <Input
                id="scheme-restday-multiplier"
                data-testid="scheme-restday-multiplier"
                value={scheme.restdayMultiplier}
                onChange={(e) => setScheme({ ...scheme, restdayMultiplier: e.target.value })}
                inputMode="decimal"
              />
            </div>
          </div>

          <div className="grid gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{t('payroll.scheme.items')}</h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setScheme({
                    ...scheme,
                    items: [...scheme.items, { ...EMPTY_ITEM, key: newKey() }],
                  })
                }
                data-testid="payroll-scheme-add-item"
              >
                <Plus className="size-4" aria-hidden />
                {t('payroll.scheme.addItem')}
              </Button>
            </div>
            {scheme.items.map((item, index) => (
              <div
                key={item.key}
                className="grid gap-3 rounded-md border p-3 sm:grid-cols-5"
                data-testid={`scheme-item-${index}`}
              >
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-code-${index}`}>
                    {t('payroll.scheme.item.code')}
                  </Label>
                  <Input
                    id={`scheme-item-code-${index}`}
                    value={item.code}
                    onChange={(e) => updateItem(index, { code: e.target.value })}
                    data-testid={`scheme-item-code-${index}`}
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-name-${index}`}>
                    {t('payroll.scheme.item.name')}
                  </Label>
                  <Input
                    id={`scheme-item-name-${index}`}
                    value={item.name}
                    onChange={(e) => updateItem(index, { name: e.target.value })}
                    data-testid={`scheme-item-name-${index}`}
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-kind-${index}`}>
                    {t('payroll.scheme.item.kind')}
                  </Label>
                  <Select
                    value={item.kind}
                    onValueChange={(v) => updateItem(index, { kind: v as SchemeItem['kind'] })}
                  >
                    <SelectTrigger
                      id={`scheme-item-kind-${index}`}
                      data-testid={`scheme-item-kind-${index}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="earning">{t('payroll.scheme.kind.earning')}</SelectItem>
                      <SelectItem value="deduction">
                        {t('payroll.scheme.kind.deduction')}
                      </SelectItem>
                      <SelectItem value="employer">{t('payroll.scheme.kind.employer')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-calc-${index}`}>
                    {t('payroll.scheme.item.calc')}
                  </Label>
                  <Select
                    value={item.calc}
                    onValueChange={(v) => updateItem(index, { calc: v as SchemeItem['calc'] })}
                  >
                    <SelectTrigger
                      id={`scheme-item-calc-${index}`}
                      data-testid={`scheme-item-calc-${index}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="percent">{t('payroll.scheme.calc.percent')}</SelectItem>
                      <SelectItem value="fixed">{t('payroll.scheme.calc.fixed')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-value-${index}`}>
                    {item.calc === 'percent'
                      ? t('payroll.scheme.item.rate')
                      : t('payroll.scheme.item.amount')}
                  </Label>
                  <div className="flex gap-1">
                    <Input
                      id={`scheme-item-value-${index}`}
                      value={item.calc === 'percent' ? (item.rate ?? '') : (item.amount ?? '')}
                      onChange={(e) =>
                        updateItem(
                          index,
                          item.calc === 'percent'
                            ? { rate: e.target.value }
                            : { amount: e.target.value }
                        )
                      }
                      inputMode="decimal"
                      data-testid={`scheme-item-value-${index}`}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`${t('common.delete')} ${item.name}`.trim()}
                      onClick={() =>
                        setScheme({
                          ...scheme,
                          items: scheme.items.filter((_, i) => i !== index),
                        })
                      }
                      data-testid={`scheme-item-remove-${index}`}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </div>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-base-${index}`}>
                    {t('payroll.scheme.item.base')}
                  </Label>
                  <Select
                    value={item.base}
                    onValueChange={(v) => updateItem(index, { base: v as SchemeItem['base'] })}
                    disabled={item.kind === 'earning'}
                  >
                    <SelectTrigger
                      id={`scheme-item-base-${index}`}
                      data-testid={`scheme-item-base-${index}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="wage">{t('payroll.scheme.base.wage')}</SelectItem>
                      <SelectItem value="gross">{t('payroll.scheme.base.gross')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-item-cap-${index}`}>{t('payroll.scheme.item.cap')}</Label>
                  <Input
                    id={`scheme-item-cap-${index}`}
                    value={item.cap ?? ''}
                    onChange={(e) =>
                      updateItem(index, { cap: e.target.value === '' ? null : e.target.value })
                    }
                    inputMode="decimal"
                    data-testid={`scheme-item-cap-${index}`}
                  />
                </div>
                <label className="flex items-end gap-2 pb-2 text-sm">
                  <input
                    type="checkbox"
                    checked={item.preTax}
                    onChange={(e) => updateItem(index, { preTax: e.target.checked })}
                    data-testid={`scheme-item-pretax-${index}`}
                  />
                  {t('payroll.scheme.item.preTax')}
                </label>
              </div>
            ))}
          </div>

          <div className="grid gap-2 rounded-md border p-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{t('payroll.scheme.incomeTax')}</h3>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={scheme.incomeTax.annualize}
                  onChange={(e) =>
                    setScheme({
                      ...scheme,
                      incomeTax: { ...scheme.incomeTax, annualize: e.target.checked },
                    })
                  }
                  data-testid="scheme-annualize"
                />
                {t('payroll.scheme.annualize')}
              </label>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{t('payroll.scheme.brackets')}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setScheme({
                    ...scheme,
                    incomeTax: {
                      ...scheme.incomeTax,
                      brackets: [...scheme.incomeTax.brackets, { ...EMPTY_BRACKET, key: newKey() }],
                    },
                  })
                }
                data-testid="payroll-scheme-add-bracket"
              >
                <Plus className="size-4" aria-hidden />
                {t('payroll.scheme.addBracket')}
              </Button>
            </div>
            {scheme.incomeTax.brackets.map((bracket, index) => (
              <div key={bracket.key} className="grid gap-3 sm:grid-cols-3">
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-bracket-upto-${index}`}>
                    {t('payroll.scheme.bracket.upTo')}
                  </Label>
                  <Input
                    id={`scheme-bracket-upto-${index}`}
                    value={bracket.upTo ?? ''}
                    placeholder={t('payroll.scheme.bracket.unlimited')}
                    onChange={(e) =>
                      updateBracket(index, {
                        upTo: e.target.value === '' ? null : e.target.value,
                      })
                    }
                    inputMode="decimal"
                    data-testid={`scheme-bracket-upto-${index}`}
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor={`scheme-bracket-rate-${index}`}>
                    {t('payroll.scheme.bracket.rate')}
                  </Label>
                  <Input
                    id={`scheme-bracket-rate-${index}`}
                    value={bracket.rate}
                    onChange={(e) => updateBracket(index, { rate: e.target.value })}
                    inputMode="decimal"
                    data-testid={`scheme-bracket-rate-${index}`}
                  />
                </div>
                <div className="flex items-end pb-1">
                  <Button
                    aria-label={`${t('common.delete')} ${index + 1}`}
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() =>
                      setScheme({
                        ...scheme,
                        incomeTax: {
                          ...scheme.incomeTax,
                          brackets: scheme.incomeTax.brackets.filter((_, i) => i !== index),
                        },
                      })
                    }
                    data-testid={`scheme-bracket-remove-${index}`}
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {error !== null && (
            <div
              role="alert"
              data-testid="payroll-scheme-error"
              className="rounded-lg border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
            >
              {error}
            </div>
          )}

          <div>
            <Button type="submit" disabled={busy} data-testid="payroll-scheme-save">
              {t('common.save')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
