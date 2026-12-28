/** The receipts of a draft claim, one line each. */
import { TaxCodePicker } from '@renderer/components/documents/TaxCodePicker'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import { useBaseCurrency } from '@renderer/state/Region'
import type { ExpenseClaimLine } from '@shared/ipc-modules/expenses'
import { Plus, Trash2 } from 'lucide-react'
import { useCallback, useMemo } from 'react'
import { nowEpoch, useClock, useHrData } from '../kit'
import { type ClaimLineDraft, emptyLine } from './claimLines'

export function ClaimLinesEditor({
  lines,
  stored,
  onChange,
}: {
  lines: readonly ClaimLineDraft[]
  /** Saved lines: their categories stay listed after being switched off. */
  stored: readonly ExpenseClaimLine[]
  onChange: (lines: ClaimLineDraft[]) => void
}) {
  const t = useT()
  const clock = useClock()
  const currency = useBaseCurrency()
  const { data, error } = useHrData(
    useCallback(() => window.api.call('expenses:listCategories', {}), [])
  )
  const categories = useMemo(() => {
    const options = new Map(stored.map((l) => [l.categoryId, l.categoryName]))
    for (const c of data?.categories ?? []) options.set(c.id, c.name)
    return [...options].map(([value, label]) => ({ value, label }))
  }, [data, stored])

  const change = (key: string, next: Partial<ClaimLineDraft>) =>
    onChange(lines.map((line) => (line.key === key ? { ...line, ...next } : line)))

  return (
    <section className="flex flex-col gap-2">
      <div>
        <h3 className="text-sm font-semibold">{t('hr.expense.lines')}</h3>
        <p className="text-xs text-muted-foreground">{t('hr.expense.linesHint')}</p>
      </div>
      {error && <ErrorNotice message={error} />}
      {data && categories.length === 0 && (
        <p className="text-sm text-muted-foreground" data-testid="expense-no-categories">
          {t('hr.expense.noCategories')}
        </p>
      )}
      <ol className="flex flex-col gap-3">
        {lines.map((line, index) => (
          <li
            key={line.key}
            className="grid gap-3 rounded-md border p-3 sm:grid-cols-6"
            data-testid={`expense-line-${index}`}
          >
            <Field label={t('hr.field.date')} required className="sm:col-span-2">
              <Input
                type="date"
                value={line.expenseDate}
                onChange={(e) => change(line.key, { expenseDate: e.target.value })}
              />
            </Field>
            <Field label={t('hr.field.category')} required className="sm:col-span-2">
              {(p) => (
                <Combobox
                  {...p}
                  options={categories}
                  value={line.categoryId}
                  onChange={(categoryId) => change(line.key, { categoryId })}
                  testId={`expense-line-category-${index}`}
                />
              )}
            </Field>
            <Field label={t('hr.field.amount')} required className="sm:col-span-2">
              <MoneyInput
                value={line.amount}
                currency={currency}
                onChange={(amount) => change(line.key, { amount })}
                data-testid={`expense-line-amount-${index}`}
              />
            </Field>
            <Field label={t('hr.field.description')} className="sm:col-span-3">
              <Input
                value={line.description}
                maxLength={200}
                onChange={(e) => change(line.key, { description: e.target.value })}
              />
            </Field>
            <Field label={t('hr.field.tax')} className="sm:col-span-2">
              {(p) => (
                <TaxCodePicker
                  id={p.id}
                  side="purchase"
                  value={line.taxCodeId}
                  onChange={(taxCodeId) => change(line.key, { taxCodeId })}
                  testId={`expense-line-tax-${index}`}
                />
              )}
            </Field>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-9 self-end justify-self-end text-destructive hover:text-destructive"
              disabled={lines.length === 1}
              aria-label={t('hr.expense.removeLine')}
              onClick={() => onChange(lines.filter((other) => other.key !== line.key))}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          </li>
        ))}
      </ol>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="w-fit"
        disabled={lines.length >= 50}
        onClick={() => onChange([...lines, emptyLine(clock.dateOf(nowEpoch()))])}
        data-testid="expense-line-add"
      >
        <Plus className="size-4" aria-hidden />
        {t('hr.expense.addLine')}
      </Button>
    </section>
  )
}
