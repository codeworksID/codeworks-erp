/**
 * Construction project tabs (Construction module): RAB budget vs actual,
 * change orders (addendum), and billing with the down payment.
 */

import { Button } from '@renderer/components/ui/button'
import { askDelete } from '@renderer/components/ui/confirm-host'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { Field } from '@renderer/pages/shared/Field'
import type { BudgetLineInfo, BudgetRowInfo, ChangeOrderInfo } from '@shared/ipc-modules/projects'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import {
  type Act,
  BillingList,
  type Category,
  CategorySelect,
  type Detail,
  Progress,
  TerminForm,
  todayInput,
  toEpoch,
} from './parts'

export interface ConstructionData {
  budgetLines: BudgetLineInfo[]
  budget: BudgetRowInfo[]
  changeOrders: ChangeOrderInfo[]
}

export function BudgetTab({ p, c, act }: { p: Detail; c: ConstructionData; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const [category, setCategory] = useState<Category>('material')
  const [desc, setDesc] = useState('')
  const [qty, setQty] = useState('1')
  const [unit, setUnit] = useState('')
  const [unitCost, setUnitCost] = useState('')

  return (
    <div className="space-y-5" data-testid="project-budget">
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('projects.rab.vsActual')}</h3>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('projects.cost.category')}</th>
                <th className="px-3 py-2 text-right">{t('projects.rab.budget')}</th>
                <th className="px-3 py-2 text-right">{t('projects.rab.actual')}</th>
                <th className="w-48 px-3 py-2">{t('projects.rab.used')}</th>
              </tr>
            </thead>
            <tbody>
              {c.budget.map((r) => {
                const pct = r.usedPct === null ? null : Number(r.usedPct)
                return (
                  <tr key={r.category} className="border-t">
                    <td className="px-3 py-1.5">{t(`projects.cat.${r.category}`)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(r.budget)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(r.actual)}</td>
                    <td className="px-3 py-1.5">
                      {pct === null ? (
                        <span className="text-xs text-muted-foreground">
                          {Number(r.actual) > 0 ? t('projects.rab.noBudget') : '–'}
                        </span>
                      ) : (
                        <div className="flex items-center gap-2">
                          <Progress pct={pct} over={pct > 100} />
                          <span className="w-12 text-right text-xs tabular-nums">{r.usedPct}%</span>
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('projects.rab.lines')}</h3>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('projects.cost.category')}</th>
                <th className="px-3 py-2">{t('projects.cost.desc')}</th>
                <th className="px-3 py-2 text-right">{t('projects.cost.qty')}</th>
                <th className="px-3 py-2 text-right">{t('projects.rab.unitCost')}</th>
                <th className="px-3 py-2 text-right">{t('projects.cost.amount')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {c.budgetLines.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                    {t('projects.rab.empty')}
                  </td>
                </tr>
              )}
              {c.budgetLines.map((l) => (
                <tr key={l.id} className="border-t">
                  <td className="px-3 py-1.5">{t(`projects.cat.${l.category}`)}</td>
                  <td className="px-3 py-1.5">{l.description}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {f.qty(l.qty)} {l.unit ?? ''}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(l.unitCost)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(l.amount)}</td>
                  <td className="px-3 py-1.5 text-right">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8"
                      aria-label={t('common.delete')}
                      onClick={async () => {
                        if (!(await askDelete(l.description))) return
                        await act(
                          window.api.call('construction:deleteBudgetLine', {
                            projectId: p.id,
                            id: l.id,
                          })
                        )
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t font-medium">
              <tr>
                <td className="px-3 py-2" colSpan={4}>
                  {t('projects.rab.total')}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(p.budgetTotal)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t('projects.cost.category')}>
            {(fp) => <CategorySelect id={fp.id} value={category} onChange={setCategory} />}
          </Field>
          <Field label={t('projects.cost.desc')} className="min-w-48 flex-1">
            <Input value={desc} onChange={(e) => setDesc(e.target.value)} data-testid="rab-desc" />
          </Field>
          <Field label={t('projects.cost.qty')}>
            <Input
              value={qty}
              onChange={(e) => setQty(e.target.value.replace(/[^\d.]/g, ''))}
              className="w-20"
              inputMode="decimal"
            />
          </Field>
          <Field label={t('projects.rab.unit')}>
            <Input
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              className="w-20"
              placeholder="sak"
            />
          </Field>
          <Field label={t('projects.rab.unitCost')}>
            <MoneyInput
              value={unitCost}
              onChange={setUnitCost}
              currency="base"
              className="w-36"
              data-testid="rab-cost"
            />
          </Field>
          <Button
            disabled={!desc.trim() || !qty || !unitCost}
            onClick={async () => {
              if (
                await act(
                  window.api.call('construction:saveBudgetLine', {
                    projectId: p.id,
                    category,
                    description: desc.trim(),
                    qty,
                    unit: unit.trim() || null,
                    unitCost,
                  })
                )
              ) {
                setDesc('')
                setQty('1')
                setUnit('')
                setUnitCost('')
              }
            }}
            data-testid="rab-add"
          >
            {t('projects.rab.add')}
          </Button>
        </div>
      </section>
    </div>
  )
}

export function ChangeOrdersTab({ p, c, act }: { p: Detail; c: ConstructionData; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const [date, setDate] = useState(todayInput())
  const [desc, setDesc] = useState('')
  const [amount, setAmount] = useState('')
  const [budget, setBudget] = useState('')
  const [deduct, setDeduct] = useState(false)
  return (
    <div className="space-y-3" data-testid="project-change-orders">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('projects.co.number')}</th>
              <th className="px-3 py-2">{t('projects.cost.date')}</th>
              <th className="px-3 py-2">{t('projects.cost.desc')}</th>
              <th className="px-3 py-2 text-right">{t('projects.co.contract')}</th>
              <th className="px-3 py-2 text-right">{t('projects.co.budget')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr className="border-t text-muted-foreground">
              <td className="px-3 py-1.5" colSpan={3}>
                {t('projects.co.original')}
              </td>
              <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(p.contractValue)}</td>
              <td />
              <td />
            </tr>
            {c.changeOrders.map((o) => (
              <tr key={o.id} className="border-t">
                <td className="px-3 py-1.5 font-mono">{o.number}</td>
                <td className="px-3 py-1.5">{f.date(o.date * 1000)}</td>
                <td className="px-3 py-1.5">{o.description}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">
                  {Number(o.amount) > 0 ? '+' : ''}
                  {f.amount(o.amount)}
                </td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(o.budgetAmount)}</td>
                <td className="px-3 py-1.5 text-right">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-8"
                    aria-label={t('common.delete')}
                    onClick={async () => {
                      if (!(await askDelete(o.number))) return
                      await act(
                        window.api.call('construction:deleteChangeOrder', {
                          projectId: p.id,
                          id: o.id,
                        })
                      )
                    }}
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t font-medium">
            <tr>
              <td className="px-3 py-2" colSpan={3}>
                {t('projects.co.newTotal')}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{f.amount(p.contractTotal)}</td>
              <td />
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      {p.status === 'active' && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border p-3">
          <Field label={t('projects.cost.date')}>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t('projects.cost.desc')} className="min-w-48 flex-1">
            <Input value={desc} onChange={(e) => setDesc(e.target.value)} data-testid="co-desc" />
          </Field>
          <Field label={t('projects.co.contract')}>
            <MoneyInput
              value={amount}
              onChange={setAmount}
              currency="base"
              className="w-40"
              data-testid="co-amount"
            />
          </Field>
          <Field label={t('projects.co.budget')} hint={t('projects.co.budgetHint')}>
            <MoneyInput value={budget} onChange={setBudget} currency="base" className="w-40" />
          </Field>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input type="checkbox" checked={deduct} onChange={(e) => setDeduct(e.target.checked)} />
            {t('projects.co.deduct')}
          </label>
          <Button
            disabled={!desc.trim() || !amount}
            onClick={async () => {
              if (
                await act(
                  window.api.call('construction:addChangeOrder', {
                    projectId: p.id,
                    date: toEpoch(date),
                    description: desc.trim(),
                    amount,
                    budgetAmount: budget || '0',
                    deduct,
                  })
                )
              ) {
                setDesc('')
                setAmount('')
                setBudget('')
                setDeduct(false)
              }
            }}
            data-testid="co-add"
          >
            {t('projects.co.add')}
          </Button>
        </div>
      )}
    </div>
  )
}

export function ConstructionBillingTab({ p, act }: { p: Detail; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const dpPct = Number(p.downPaymentPct)
  const dpBilled = Number(p.downPaymentBilled) > 0
  const terminBilled = p.billings.some((b) => b.kind === 'progress')
  return (
    <div className="space-y-4" data-testid="project-billing">
      {p.status === 'active' && dpPct > 0 && !dpBilled && !terminBilled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-4">
          <div>
            <p className="font-medium">{t('projects.dp.title')}</p>
            <p className="text-sm text-muted-foreground">
              {t('projects.dp.body', {
                pct: p.downPaymentPct,
                amount: f.amount(String((Number(p.contractTotal) * dpPct) / 100)),
              })}
            </p>
          </div>
          <Button
            onClick={() =>
              void act(window.api.call('construction:billDownPayment', { projectId: p.id }))
            }
            data-testid="bill-dp"
          >
            {t('projects.dp.bill')}
          </Button>
        </div>
      )}
      {dpBilled && (
        <p className="text-sm text-muted-foreground">
          {t('projects.dp.status', {
            billed: f.amount(p.downPaymentBilled),
            left: f.amount(p.downPaymentOutstanding),
          })}
        </p>
      )}
      <TerminForm p={p} act={act} />
      <BillingList p={p} />
      <p className="text-xs text-muted-foreground">{t('projects.bill.hintConstruction')}</p>
    </div>
  )
}
