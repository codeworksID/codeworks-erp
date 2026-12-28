/**
 * Budgeting: a yearly budget per income and expense account by
 * month, and how the actual figures from the ledger compare — for the
 * month and the year to date.
 */

import { Button } from '@renderer/components/ui/button'
import { askDelete } from '@renderer/components/ui/confirm-host'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { accountName } from '@renderer/i18n/active'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { monthNames, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useAct } from '@renderer/pages/commerce/kit'
import { Progress } from '@renderer/pages/projects/parts'
import { Field } from '@renderer/pages/shared/Field'
import type {
  BudgetDetailInfo,
  BudgetSummaryInfo,
  BudgetVsActualInfo,
} from '@shared/ipc-modules/pricing'
import { Plus, Save, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

const MONTH_NUMBERS = Array.from({ length: 12 }, (_, i) => i + 1)

export function BudgetTab() {
  const t = useT()
  const act = useAct()
  const [budgets, setBudgets] = useState<BudgetSummaryInfo[]>([])
  const [id, setId] = useState<string | null>(null)
  const [view, setView] = useState<'compare' | 'edit'>('compare')
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    const res = await act(window.api.call('budget:list', {}))
    if (res) {
      setBudgets(res.budgets)
      setId((cur) => cur ?? res.budgets[0]?.id ?? null)
    }
  }, [act])
  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="budget-tab">
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('commerce.bg.budget')}>
          <Select value={id ?? ''} onValueChange={setId}>
            <SelectTrigger className="w-64">
              <SelectValue placeholder={t('commerce.bg.none')} />
            </SelectTrigger>
            <SelectContent>
              {budgets.map((b) => (
                <SelectItem key={b.id} value={b.id}>
                  {b.year} · {b.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {id && (
          <div className="flex rounded-md border p-0.5">
            {(['compare', 'edit'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setView(v)}
                className={cn(
                  'rounded px-3 py-1.5 text-sm',
                  view === v ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'
                )}
                data-testid={`budget-view-${v}`}
              >
                {t(`commerce.bg.view.${v}`)}
              </button>
            ))}
          </div>
        )}
        <Button
          type="button"
          className="ml-auto"
          onClick={() => setCreating(true)}
          data-testid="budget-new"
        >
          <Plus className="h-4 w-4" />
          {t('commerce.bg.new')}
        </Button>
      </div>
      {!id && <p className="text-sm text-muted-foreground">{t('commerce.bg.intro')}</p>}
      {id && view === 'compare' && <CompareView key={id} budgetId={id} />}
      {id && view === 'edit' && (
        <EditView
          key={id}
          budgetId={id}
          onChanged={load}
          onDeleted={async () => {
            setId(null)
            await load()
          }}
        />
      )}
      {creating && (
        <CreateBudgetDialog
          onClose={() => setCreating(false)}
          onCreated={async (newId) => {
            setCreating(false)
            setId(newId)
            setView('edit')
            await load()
          }}
        />
      )}
    </div>
  )
}

function CompareView({ budgetId }: { budgetId: string }) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const months = monthNames(useLocale().locale)
  const [month, setMonth] = useState(new Date().getMonth() + 1)
  const [report, setReport] = useState<BudgetVsActualInfo | null>(null)

  useEffect(() => {
    void (async () => {
      const res = await act(window.api.call('budget:vsActual', { budgetId, month }))
      if (res) setReport(res.report)
    })()
  }, [act, budgetId, month])

  if (!report) return null
  const tiles = [
    { key: 'income', v: report.totals.income, good: 'over' },
    { key: 'expense', v: report.totals.expense, good: 'under' },
    { key: 'profit', v: report.totals.profit, good: 'over' },
  ] as const
  const section = (type: 'revenue' | 'expense') => report.rows.filter((r) => r.type === type)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto" data-testid="budget-compare">
      <div className="flex items-end gap-2">
        <Field label={t('commerce.bg.through')}>
          <Select value={String(month)} onValueChange={(v) => setMonth(Number(v))}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {months.map((m, i) => (
                <SelectItem key={m} value={String(i + 1)}>
                  {m} {report.year}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {tiles.map(({ key, v, good }) => {
          const diff = Number(v.actualYtd) - Number(v.budgetYtd)
          const ok = good === 'over' ? diff >= 0 : diff <= 0
          return (
            <div key={key} className="rounded-lg border p-3">
              <div className="text-xs text-muted-foreground">{t(`commerce.bg.tile.${key}`)}</div>
              <div className="text-lg font-semibold tabular-nums">{f.money(v.actualYtd)}</div>
              <div className="text-xs text-muted-foreground">
                {t('commerce.bg.ofBudget', { amount: f.money(v.budgetYtd) })}
              </div>
              <div
                className={cn(
                  'text-xs font-medium',
                  ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                )}
              >
                {diff >= 0 ? '+' : ''}
                {f.money(String(diff))}
              </div>
            </div>
          )
        })}
      </div>
      {(['revenue', 'expense'] as const).map((type) => (
        <section key={type} className="space-y-1">
          <h3 className="text-sm font-semibold">{t(`commerce.bg.section.${type}`)}</h3>
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">{t('commerce.bg.account')}</th>
                  <th className="px-3 py-2 text-right">
                    {t('commerce.bg.budgetMonth', { m: months[month - 1] ?? '' })}
                  </th>
                  <th className="px-3 py-2 text-right">
                    {t('commerce.bg.actualMonth', { m: months[month - 1] ?? '' })}
                  </th>
                  <th className="px-3 py-2 text-right">{t('commerce.bg.budgetYtd')}</th>
                  <th className="px-3 py-2 text-right">{t('commerce.bg.actualYtd')}</th>
                  <th className="px-3 py-2 text-right">{t('commerce.bg.variance')}</th>
                  <th className="w-44 px-3 py-2">{t('commerce.bg.used')}</th>
                </tr>
              </thead>
              <tbody>
                {section(type).map((r) => {
                  const pct = r.usedPct === null ? null : Number(r.usedPct)
                  const v = Number(r.varianceYtd)
                  const bad = type === 'expense' ? v > 0 : v < 0
                  return (
                    <tr key={r.accountId} className="border-t">
                      <td className="px-3 py-1.5">
                        <span className="font-mono text-xs text-muted-foreground">{r.code}</span>{' '}
                        {accountName(r.code, r.name)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {f.amount(r.budgetMonth)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {f.amount(r.actualMonth)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {f.amount(r.budgetYtd)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {f.amount(r.actualYtd)}
                      </td>
                      <td
                        className={cn(
                          'px-3 py-1.5 text-right tabular-nums',
                          v !== 0 &&
                            (bad
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-emerald-700 dark:text-emerald-400')
                        )}
                      >
                        {v > 0 ? '+' : ''}
                        {f.amount(r.varianceYtd)}
                      </td>
                      <td className="px-3 py-1.5">
                        {pct === null ? (
                          <span className="text-xs text-muted-foreground">
                            {t('commerce.bg.noBudget')}
                          </span>
                        ) : (
                          <div className="flex items-center gap-2">
                            <Progress pct={pct} over={type === 'expense' && pct > 100} />
                            <span className="w-12 text-right text-xs tabular-nums">
                              {r.usedPct}%
                            </span>
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {section(type).length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-4 text-center text-muted-foreground">
                      {t('commerce.bg.emptySection')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  )
}

function EditView(props: {
  budgetId: string
  onChanged: () => Promise<void>
  onDeleted: () => Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const months = monthNames(useLocale().locale)
  const [budget, setBudget] = useState<BudgetDetailInfo | null>(null)
  const [grid, setGrid] = useState<Record<string, string[]>>({})
  const [dirty, setDirty] = useState<Set<string>>(new Set())

  const load = useCallback(async () => {
    const res = await act(window.api.call('budget:get', { id: props.budgetId }))
    if (!res) return
    setBudget(res.budget)
    setGrid(
      Object.fromEntries(
        res.budget.accounts.map((a) => [a.accountId, a.months.map((m) => String(Number(m)))])
      )
    )
    setDirty(new Set())
  }, [act, props.budgetId])
  useEffect(() => {
    void load()
  }, [load])

  if (!budget) return null

  const setCell = (accountId: string, i: number, value: string) => {
    setGrid((g) => ({
      ...g,
      [accountId]: (g[accountId] ?? []).map((v, j) => (j === i ? value : v)),
    }))
    setDirty((d) => new Set(d).add(accountId))
  }
  /** Spread an annual amount over 12 months; the rounding rest goes to December. */
  const spread = (accountId: string, total: string) => {
    const n = Math.round(Number(total.replace(/[^\d-]/g, '')) || 0)
    const each = Math.trunc(n / 12)
    const row = Array.from({ length: 12 }, (_, i) => String(i === 11 ? n - each * 11 : each))
    setGrid((g) => ({ ...g, [accountId]: row }))
    setDirty((d) => new Set(d).add(accountId))
  }
  const save = async () => {
    const res = await act(
      window.api.call('budget:saveLines', {
        budgetId: budget.id,
        accounts: [...dirty].map((accountId) => ({
          accountId,
          months: (grid[accountId] ?? []).map((v) => String(Math.round(Number(v) || 0))),
        })),
      })
    )
    if (res) {
      toast?.({ title: t('commerce.saved') })
      await load()
      await props.onChanged()
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="budget-edit">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-muted-foreground">{t('commerce.bg.editHint')}</p>
        <div className="ml-auto flex gap-2">
          <Button
            type="button"
            disabled={dirty.size === 0}
            onClick={() => void save()}
            data-testid="budget-save"
          >
            <Save className="h-4 w-4" />
            {t('commerce.save')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={async () => {
              if (!(await askDelete(budget.name, t('commerce.bg.deleteConfirm')))) return
              if (await act(window.api.call('budget:delete', { id: budget.id })))
                await props.onDeleted()
            }}
          >
            <Trash2 className="h-4 w-4" />
            {t('commerce.delete')}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border">
        <table className="text-sm">
          <thead className="sticky top-0 z-10 bg-muted text-left text-xs text-muted-foreground">
            <tr>
              <th className="sticky left-0 z-10 min-w-56 bg-muted px-3 py-2">
                {t('commerce.bg.account')}
              </th>
              <th className="min-w-36 px-2 py-2 text-right">{t('commerce.bg.yearTotal')}</th>
              {months.map((m) => (
                <th key={m} className="min-w-28 px-2 py-2 text-right">
                  {m}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(['revenue', 'expense'] as const).map((type) => (
              <BudgetSection
                key={type}
                title={t(`commerce.bg.section.${type}`)}
                accounts={budget.accounts.filter((a) => a.type === type)}
                grid={grid}
                setCell={setCell}
                spread={spread}
                fmt={f.amount}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function BudgetSection(props: {
  title: string
  accounts: BudgetDetailInfo['accounts']
  grid: Record<string, string[]>
  setCell: (accountId: string, i: number, value: string) => void
  spread: (accountId: string, total: string) => void
  fmt: (v: string) => string
}) {
  const months = monthNames(useLocale().locale)
  return (
    <>
      <tr className="border-t bg-muted/30">
        <td colSpan={14} className="sticky left-0 px-3 py-1.5 text-xs font-semibold">
          {props.title}
        </td>
      </tr>
      {props.accounts.map((a) => {
        const row = props.grid[a.accountId] ?? []
        const total = row.reduce((s, v) => s + (Number(v) || 0), 0)
        return (
          <tr key={a.accountId} className="border-t">
            <td className="sticky left-0 bg-background px-3 py-1">
              <span className="font-mono text-xs text-muted-foreground">{a.code}</span>{' '}
              {accountName(a.code, a.name)}
            </td>
            <td className="px-1 py-1">
              <Input
                aria-label={accountName(a.code, a.name)}
                className="h-8 text-right font-medium"
                defaultValue={total ? String(total) : ''}
                key={total}
                inputMode="numeric"
                onBlur={(e) => {
                  if (Number(e.target.value || 0) !== total)
                    props.spread(a.accountId, e.target.value)
                }}
                data-testid={`budget-total-${a.code}`}
              />
            </td>
            {MONTH_NUMBERS.map((m, i) => (
              <td key={m} className="px-1 py-1">
                <Input
                  aria-label={`${accountName(a.code, a.name)}, ${months[i]}`}
                  className="h-8 text-right tabular-nums"
                  inputMode="numeric"
                  value={row[i] === '0' ? '' : (row[i] ?? '')}
                  placeholder="0"
                  onChange={(e) =>
                    props.setCell(a.accountId, i, e.target.value.replace(/[^\d-]/g, ''))
                  }
                />
              </td>
            ))}
          </tr>
        )
      })}
    </>
  )
}

function CreateBudgetDialog(props: {
  onClose: () => void
  onCreated: (id: string) => Promise<void>
}) {
  const t = useT()
  const act = useAct()
  const thisYear = new Date().getFullYear()
  const [year, setYear] = useState(String(thisYear + (new Date().getMonth() >= 9 ? 1 : 0)))
  const [name, setName] = useState(t('commerce.bg.defaultName'))
  const [source, setSource] = useState<'empty' | 'actual'>('actual')
  const [fromYear, setFromYear] = useState(String(thisYear))
  const [growth, setGrowth] = useState('10')

  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-md" data-testid="budget-dialog">
        <DialogHeader>
          <DialogTitle>{t('commerce.bg.new')}</DialogTitle>
          <DialogDescription>{t('commerce.bg.newDesc')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('commerce.bg.year')}>
            <Input inputMode="numeric" value={year} onChange={(e) => setYear(e.target.value)} />
          </Field>
          <Field label={t('commerce.name')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('commerce.bg.startFrom')} className="sm:col-span-2">
            <Select value={source} onValueChange={(v) => setSource(v as 'empty' | 'actual')}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="actual">{t('commerce.bg.fromActual')}</SelectItem>
                <SelectItem value="empty">{t('commerce.bg.fromEmpty')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {source === 'actual' && (
            <>
              <Field label={t('commerce.bg.actualYear')}>
                <Input
                  inputMode="numeric"
                  value={fromYear}
                  onChange={(e) => setFromYear(e.target.value)}
                />
              </Field>
              <Field label={t('commerce.bg.growth')}>
                <Input
                  inputMode="decimal"
                  value={growth}
                  onChange={(e) => setGrowth(e.target.value)}
                />
              </Field>
            </>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!name.trim() || !/^\d{4}$/.test(year)}
            data-testid="budget-create"
            onClick={async () => {
              const res = await act(
                window.api.call('budget:create', {
                  year: Number(year),
                  name: name.trim(),
                  ...(source === 'actual'
                    ? { fromActualYear: Number(fromYear), growthPct: growth || '0' }
                    : {}),
                })
              )
              if (res) await props.onCreated(res.budget.id)
            }}
          >
            {t('commerce.bg.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
