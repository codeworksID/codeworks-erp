/**
 * Project tabs shared by both modules (services and construction):
 * tasks & milestones, costs booked to the job, billing (termin,
 * retention, down payment, time, retainer) and linked documents with the
 * customer's withholding tax.
 */

import {
  itemTracking,
  LotPickerDialog,
  type LotsEntry,
} from '@renderer/components/documents/LotsDialog'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { askDelete, askVoid } from '@renderer/components/ui/confirm-host'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import type { CashAccountInfo } from '@shared/ipc-modules/bank'
import type {
  ProjectBillingInfo,
  ProjectCostInfo,
  ProjectDocumentInfo,
  ProjectSummaryInfo,
  ProjectTaskInfo,
} from '@shared/ipc-modules/projects'
import Decimal from 'decimal.js'
import { Boxes, CheckCircle2, Circle, CircleDot, Flag, Link2, Trash2, Unlink } from 'lucide-react'
import { useEffect, useState } from 'react'

export type Detail = ProjectSummaryInfo & {
  documents: ProjectDocumentInfo[]
  billings: ProjectBillingInfo[]
  tasks: ProjectTaskInfo[]
  costEntries: ProjectCostInfo[]
}

export const CATEGORIES = ['material', 'labour', 'subcontract', 'equipment', 'overhead'] as const
export type Category = (typeof CATEGORIES)[number]

/** Run an action; report a failure; then refresh. */
export type Act = (p: Promise<{ ok: true } | { ok: false; message: string }>) => Promise<boolean>

export function todayInput(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** `yyyy-mm-dd` → epoch seconds at local noon (safe across time zones). */
export function toEpoch(date: string): number {
  return Math.floor(new Date(`${date}T12:00:00`).getTime() / 1000)
}

/** True when the raw quantity input parses as a strictly positive decimal. */
function isPositiveQty(raw: string): boolean {
  if (raw.trim() === '') return false
  try {
    return new Decimal(raw).gt(0)
  } catch {
    return false
  }
}

export function Tile(props: {
  label: string
  value: string
  sub?: string | undefined
  tone?: 'good' | 'bad' | undefined
}) {
  return (
    <div className="rounded-lg border bg-card p-3">
      <div className="text-xs text-muted-foreground">{props.label}</div>
      <div
        className={cn(
          'mt-0.5 text-lg font-semibold tabular-nums',
          props.tone === 'bad' && 'text-destructive',
          props.tone === 'good' && 'text-emerald-700 dark:text-emerald-400'
        )}
      >
        {props.value}
      </div>
      {props.sub && <div className="text-xs text-muted-foreground">{props.sub}</div>}
    </div>
  )
}

export function Progress({ pct, over }: { pct: number; over?: boolean }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn('h-full rounded-full', over ? 'bg-destructive' : 'bg-primary')}
        style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
      />
    </div>
  )
}

export function CategorySelect(props: {
  value: Category
  onChange: (v: Category) => void
  id?: string
}) {
  const t = useT()
  return (
    <Select value={props.value} onValueChange={(v) => props.onChange(v as Category)}>
      <SelectTrigger id={props.id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {CATEGORIES.map((c) => (
          <SelectItem key={c} value={c}>
            {t(`projects.cat.${c}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

// ── Tasks ────────────────────────────────────────────────────────────────

const STATUS_ICON = { todo: Circle, doing: CircleDot, done: CheckCircle2 } as const
const NEXT_STATUS = { todo: 'doing', doing: 'done', done: 'todo' } as const

export function TasksTab({ p, act }: { p: Detail; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const [title, setTitle] = useState('')
  const [due, setDue] = useState('')
  const [milestone, setMilestone] = useState(false)
  const [amount, setAmount] = useState('')
  const active = p.status === 'active'

  const save = (task: ProjectTaskInfo, patch: Partial<ProjectTaskInfo>) =>
    act(
      window.api.call('projects:saveTask', {
        projectId: p.id,
        id: task.id,
        title: patch.title ?? task.title,
        dueDate: patch.dueDate === undefined ? task.dueDate : patch.dueDate,
        status: patch.status ?? task.status,
        isMilestone: patch.isMilestone ?? task.isMilestone,
        amount: task.amount,
      })
    )

  return (
    <div className="space-y-3" data-testid="project-tasks">
      <ul className="divide-y rounded-lg border">
        {p.tasks.length === 0 && (
          <li className="px-3 py-6 text-center text-sm text-muted-foreground">
            {t('projects.tasks.empty')}
          </li>
        )}
        {p.tasks.map((task) => {
          const Icon = STATUS_ICON[task.status]
          const overdue =
            task.status !== 'done' && task.dueDate !== null && task.dueDate * 1000 < Date.now()
          return (
            <li key={task.id} className="flex items-center gap-3 px-3 py-2">
              <button
                aria-label={t(`projects.task.${task.status}`)}
                type="button"
                title={t(`projects.task.${task.status}`)}
                onClick={() => void save(task, { status: NEXT_STATUS[task.status] })}
                className={cn(
                  'shrink-0',
                  task.status === 'done'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-muted-foreground'
                )}
              >
                <Icon className="size-5" aria-hidden />
              </button>
              <div className="min-w-0 flex-1">
                <div
                  className={cn(
                    'flex items-center gap-2 text-sm',
                    task.status === 'done' && 'text-muted-foreground line-through'
                  )}
                >
                  {task.isMilestone && (
                    <Flag className="size-3.5 text-amber-700 dark:text-amber-400" aria-hidden />
                  )}
                  {task.title}
                </div>
                <div className={cn('text-xs text-muted-foreground', overdue && 'text-destructive')}>
                  {task.dueDate ? f.date(task.dueDate * 1000) : t('projects.task.noDue')}
                  {task.isMilestone && Number(task.amount) > 0 && ` · ${f.amount(task.amount)}`}
                </div>
              </div>
              {task.isMilestone &&
                Number(task.amount) > 0 &&
                (task.invoiceId ? (
                  <span className="text-xs text-muted-foreground">
                    {task.documentNumber ?? t('projects.draft')}
                  </span>
                ) : (
                  active && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void act(
                          window.api.call('projects:billMilestone', {
                            projectId: p.id,
                            taskId: task.id,
                          })
                        )
                      }
                    >
                      {t('projects.task.bill')}
                    </Button>
                  )
                ))}
              {!task.invoiceId && (
                <Button
                  aria-label={t('common.delete')}
                  size="icon"
                  variant="ghost"
                  className="size-8"
                  title={t('common.delete')}
                  onClick={async () => {
                    if (!(await askDelete(task.title))) return
                    await act(
                      window.api.call('projects:deleteTask', { projectId: p.id, id: task.id })
                    )
                  }}
                >
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('projects.task.title')} className="min-w-56 flex-1">
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            data-testid="task-title"
          />
        </Field>
        <Field label={t('projects.task.due')}>
          <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </Field>
        <label className="flex h-9 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={milestone}
            onChange={(e) => setMilestone(e.target.checked)}
          />
          {t('projects.task.milestone')}
        </label>
        {milestone && (
          <Field label={t('projects.task.amount')}>
            <MoneyInput value={amount} onChange={setAmount} currency="base" className="w-40" />
          </Field>
        )}
        <Button
          disabled={!title.trim()}
          onClick={async () => {
            if (
              await act(
                window.api.call('projects:saveTask', {
                  projectId: p.id,
                  title: title.trim(),
                  dueDate: due ? toEpoch(due) : null,
                  isMilestone: milestone,
                  amount: milestone && amount ? amount : '0',
                })
              )
            ) {
              setTitle('')
              setDue('')
              setAmount('')
              setMilestone(false)
            }
          }}
          data-testid="task-add"
        >
          {t('projects.task.add')}
        </Button>
      </div>
    </div>
  )
}

// ── Costs booked to the job ──────────────────────────────────────────────

export function CostsTab({ p, act, allowRebill }: { p: Detail; act: Act; allowRebill: boolean }) {
  const t = useT()
  const f = useFormatters()
  const [mode, setMode] = useState<'expense' | 'material'>('expense')
  const [cash, setCash] = useState<CashAccountInfo[]>([])
  const [items, setItems] = useState<Array<{ value: string; label: string }>>([])
  const [date, setDate] = useState(todayInput())
  const [desc, setDesc] = useState('')
  const [amount, setAmount] = useState('')
  const [category, setCategory] = useState<Category>('overhead')
  const [payFrom, setPayFrom] = useState('1100')
  const [rebill, setRebill] = useState(false)
  const [itemId, setItemId] = useState('')
  const [qty, setQty] = useState('')
  // Stock tracking (D1): a tracked material can carry the lots it comes
  // out of. Optional — main falls back to FEFO for a batch item.
  const [warehouseId, setWarehouseId] = useState('')
  const [materialTracking, setMaterialTracking] = useState<'batch' | 'serial' | null>(null)
  const [materialLots, setMaterialLots] = useState<LotsEntry[]>([])
  const [lotsOpen, setLotsOpen] = useState(false)

  useEffect(() => {
    void window.api
      .getDefaultWarehouse({})
      .then((res) => setWarehouseId(res.warehouse.id))
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    setMaterialLots([])
    if (!itemId) {
      setMaterialTracking(null)
      return
    }
    let cancelled = false
    void itemTracking(itemId).then((tracking) => {
      if (cancelled) return
      setMaterialTracking(tracking === 'batch' || tracking === 'serial' ? tracking : null)
    })
    return () => {
      cancelled = true
    }
  }, [itemId])

  useEffect(() => {
    void window.api.call('cashAccounts:list', {}).then((r) => r.ok && setCash(r.accounts))
    void window.api
      .listInventoryItems({})
      .then((r) =>
        setItems(
          r.items
            .filter((i) => i.itemType !== 'service' && i.isActive)
            .map((i) => ({ value: i.id, label: `${i.name} (${i.sku})` }))
        )
      )
  }, [])

  const live = p.costEntries.filter((c) => !c.voided)
  const total = live.reduce((s, c) => s + Number(c.amount), 0)

  return (
    <div className="space-y-3" data-testid="project-costs">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('projects.cost.date')}</th>
              <th className="px-3 py-2">{t('projects.cost.desc')}</th>
              <th className="px-3 py-2">{t('projects.cost.category')}</th>
              <th className="px-3 py-2 text-right">{t('projects.cost.amount')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {p.costEntries.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                  {t('projects.cost.empty')}
                </td>
              </tr>
            )}
            {p.costEntries.map((c) => (
              <tr
                key={c.id}
                className={cn('border-t', c.voided && 'text-muted-foreground line-through')}
              >
                <td className="px-3 py-1.5">{f.date(c.date * 1000)}</td>
                <td className="px-3 py-1.5">
                  {c.description}
                  {c.kind === 'material' && c.qty && (
                    <span className="ml-1 text-xs text-muted-foreground">
                      ({f.qty(c.qty)} × {f.amount(c.unitCost ?? '0')})
                    </span>
                  )}
                  {c.rebillable && (
                    <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] text-primary">
                      {c.invoiceId ? t('projects.cost.rebilled') : t('projects.cost.rebillable')}
                    </span>
                  )}
                </td>
                <td className="px-3 py-1.5">{t(`projects.cat.${c.category}`)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(c.amount)}</td>
                <td className="px-3 py-1.5 text-right">
                  {!c.voided && !c.invoiceId && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        if (!(await askVoid(c.description))) return
                        await act(
                          window.api.call('projects:voidCost', { projectId: p.id, id: c.id })
                        )
                      }}
                    >
                      {t('projects.cost.void')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t font-medium">
            <tr>
              <td className="px-3 py-2" colSpan={3}>
                {t('projects.total')}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{f.amount(String(total))}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      {p.status === 'active' && (
        <div className="space-y-2 rounded-lg border p-3">
          <div className="flex gap-1">
            {(['expense', 'material'] as const).map((m) => (
              <Button
                key={m}
                size="sm"
                variant={mode === m ? 'default' : 'outline'}
                onClick={() => {
                  setMode(m)
                  setCategory(m === 'material' ? 'material' : 'overhead')
                }}
              >
                {t(`projects.cost.mode.${m}`)}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field label={t('projects.cost.date')}>
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            {mode === 'expense' ? (
              <>
                <Field label={t('projects.cost.desc')} className="min-w-48 flex-1">
                  <Input
                    value={desc}
                    onChange={(e) => setDesc(e.target.value)}
                    data-testid="cost-desc"
                  />
                </Field>
                <Field label={t('projects.cost.amount')}>
                  <MoneyInput
                    value={amount}
                    onChange={setAmount}
                    currency="base"
                    className="w-40"
                  />
                </Field>
                <Field label={t('projects.cost.payFrom')}>
                  {(fp) => (
                    <Select value={payFrom} onValueChange={setPayFrom}>
                      <SelectTrigger id={fp.id} className="w-44">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {cash.map((a) => (
                          <SelectItem key={a.code} value={a.code}>
                            {a.code} · {accountName(a.code, a.name)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              </>
            ) : (
              <>
                <Field label={t('projects.cost.item')} className="min-w-56 flex-1">
                  <Combobox options={items} value={itemId} onChange={setItemId} />
                </Field>
                <Field label={t('projects.cost.qty')}>
                  <Input
                    value={qty}
                    onChange={(e) => setQty(e.target.value.replace(/[^\d.]/g, ''))}
                    inputMode="decimal"
                    className="w-24"
                  />
                </Field>
                {materialTracking && warehouseId && isPositiveQty(qty) && (
                  <Button
                    type="button"
                    variant="outline"
                    className="h-9 gap-1.5"
                    onClick={() => setLotsOpen(true)}
                    data-testid="cost-lots"
                  >
                    <Boxes className="h-4 w-4" />
                    {materialLots.length > 0
                      ? t('lotsdoc.countBadge', { count: materialLots.length })
                      : t('lotsdoc.project.materialLots')}
                  </Button>
                )}
              </>
            )}
            <Field label={t('projects.cost.category')}>
              {(fp) => <CategorySelect id={fp.id} value={category} onChange={setCategory} />}
            </Field>
            {mode === 'expense' && allowRebill && (
              <label className="flex h-9 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={rebill}
                  onChange={(e) => setRebill(e.target.checked)}
                />
                {t('projects.cost.rebill')}
              </label>
            )}
            <Button
              disabled={mode === 'expense' ? !desc.trim() || !amount : !itemId || !qty}
              onClick={async () => {
                const ok =
                  mode === 'expense'
                    ? await act(
                        window.api.call('projects:addExpense', {
                          projectId: p.id,
                          date: toEpoch(date),
                          description: desc.trim(),
                          amount,
                          category,
                          cashAccountCode: payFrom,
                          rebillable: allowRebill && rebill,
                        })
                      )
                    : await act(
                        window.api.call('projects:issueMaterial', {
                          projectId: p.id,
                          date: toEpoch(date),
                          itemId,
                          qty,
                          category,
                          ...(materialLots.length > 0
                            ? {
                                lots: materialLots.map((lot) => ({
                                  lotNo: lot.lotNo,
                                  qty: lot.qty,
                                  ...(lot.expiryDate !== null
                                    ? { expiryDate: lot.expiryDate }
                                    : {}),
                                  ...(lot.mfgDate !== null ? { mfgDate: lot.mfgDate } : {}),
                                })),
                              }
                            : {}),
                        })
                      )
                if (ok) {
                  setDesc('')
                  setAmount('')
                  setQty('')
                  setItemId('')
                  setMaterialLots([])
                  setRebill(false)
                }
              }}
              data-testid="cost-add"
            >
              {t('projects.cost.add')}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t(`projects.cost.hint.${mode}`)}</p>
        </div>
      )}
      {lotsOpen && materialTracking && warehouseId && itemId && (
        <LotPickerDialog
          itemId={itemId}
          warehouseId={warehouseId}
          qty={qty}
          tracking={materialTracking}
          value={materialLots}
          onPick={setMaterialLots}
          onClose={() => setLotsOpen(false)}
        />
      )}
    </div>
  )
}

// ── Billing ──────────────────────────────────────────────────────────────

export function BillingList({ p }: { p: Detail }) {
  const t = useT()
  const f = useFormatters()
  const route = useOptionalRoute()
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm" data-testid="project-billings">
        <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-3 py-2">{t('projects.bill.desc')}</th>
            <th className="px-3 py-2">{t('projects.bill.kind')}</th>
            <th className="px-3 py-2 text-right">{t('projects.bill.gross')}</th>
            <th className="px-3 py-2 text-right">{t('projects.bill.deductions')}</th>
            <th className="px-3 py-2">{t('projects.bill.invoice')}</th>
          </tr>
        </thead>
        <tbody>
          {p.billings.length === 0 && (
            <tr>
              <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                {t('projects.bill.empty')}
              </td>
            </tr>
          )}
          {p.billings.map((b) => {
            const deduct = Number(b.retention) + Number(b.dpRecovery)
            return (
              <tr key={b.id} className="border-t">
                <td className="px-3 py-1.5">{b.description}</td>
                <td className="px-3 py-1.5 text-muted-foreground">
                  {t(`projects.kind.${b.kind}`)}
                </td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(b.gross)}</td>
                <td className="px-3 py-1.5 text-right text-muted-foreground tabular-nums">
                  {deduct > 0 ? `−${f.amount(String(deduct))}` : ''}
                </td>
                <td className="px-3 py-1.5">
                  <button
                    type="button"
                    className="text-primary underline-offset-2 hover:underline"
                    onClick={() => route?.navigate('invoiceDetail', { id: b.invoiceId })}
                  >
                    {b.documentNumber ?? t('projects.draft')}
                  </button>
                  <span className="ml-2 text-xs text-muted-foreground">{b.invoiceStatus}</span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Termin by % of the contract (and retention release). */
export function TerminForm({ p, act }: { p: Detail; act: Act }) {
  const t = useT()
  const [percent, setPercent] = useState('')
  const [desc, setDesc] = useState('')
  if (p.status !== 'active') return null
  const termins = p.billings.filter((b) => b.kind === 'progress').length
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label={t('projects.bill.desc')}>
        <Input
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
          placeholder={`Termin ${termins + 1}`}
        />
      </Field>
      <Field label={t('projects.bill.percent')}>
        <Input
          value={percent}
          onChange={(e) => setPercent(e.target.value.replace(/[^\d.]/g, ''))}
          className="w-24"
          inputMode="decimal"
          data-testid="project-percent"
        />
      </Field>
      <Button
        disabled={!percent}
        onClick={async () => {
          if (
            await act(
              window.api.call('projects:billProgress', {
                projectId: p.id,
                description: desc || `Termin ${termins + 1}`,
                percent,
              })
            )
          ) {
            setPercent('')
            setDesc('')
          }
        }}
        data-testid="project-bill"
      >
        {t('projects.bill')}
      </Button>
      {Number(p.retentionHeld) > 0 && (
        <Button
          variant="outline"
          onClick={() =>
            void act(window.api.call('projects:releaseRetention', { projectId: p.id }))
          }
          data-testid="project-release"
        >
          {t('projects.release')}
        </Button>
      )}
    </div>
  )
}

// ── Documents & withholding ──────────────────────────────────────────────

export function DocumentsTab({ p, act }: { p: Detail; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const [linkable, setLinkable] = useState<Array<{ value: string; label: string }>>([])
  const [linkId, setLinkId] = useState('')
  const [category, setCategory] = useState<Category>('subcontract')
  const construction = p.kind === 'construction'
  const whKey = construction ? 'projects.wh.pph42' : 'projects.wh.pph23'

  useEffect(() => {
    const inProject = new Set(p.documents.map((d) => d.docId))
    void Promise.all([
      window.api.listVendorBills({ status: ['posted', 'paid'] }),
      window.api.listInvoices({ customerId: p.customerId }),
    ]).then(([bills, invoices]) => {
      setLinkable([
        ...(bills.ok ? bills.vendorBills : [])
          .filter((b) => !inProject.has(b.id))
          .map((b) => ({
            value: `vendor_bill:${b.id}`,
            label: `${t('projects.doc.vendor_bill')} ${b.documentNumber ?? b.id} · ${f.amount(b.total)}`,
          })),
        ...(invoices.ok ? invoices.invoices : [])
          .filter((i) => !inProject.has(i.id))
          .map((i) => ({
            value: `sales_invoice:${i.id}`,
            label: `${t('projects.doc.sales_invoice')} ${i.documentNumber ?? i.id} · ${f.amount(i.total)}`,
          })),
      ])
    })
  }, [p, f, t])

  const projectMade = new Set(p.billings.map((b) => b.invoiceId))
  const picked = linkId.split(':')[0]

  return (
    <div className="space-y-3" data-testid="project-documents">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('projects.doc.type')}</th>
              <th className="px-3 py-2">{t('projects.doc.number')}</th>
              <th className="px-3 py-2">{t('projects.doc.party')}</th>
              <th className="px-3 py-2 text-right">{t('projects.doc.subtotal')}</th>
              <th className="px-3 py-2 text-right">{t('projects.doc.balance')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {p.documents.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                  {t('projects.doc.empty')}
                </td>
              </tr>
            )}
            {p.documents.map((d) => (
              <tr key={d.docId} className="border-t">
                <td className="px-3 py-1.5">
                  {t(`projects.doc.${d.docType}`)}
                  {d.category && (
                    <span className="ml-1 text-xs text-muted-foreground">
                      · {t(`projects.cat.${d.category}`)}
                    </span>
                  )}
                </td>
                <td className="px-3 py-1.5">{d.documentNumber ?? t('projects.draft')}</td>
                <td className="px-3 py-1.5">{d.partyName}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(d.subtotal)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">
                  {d.balance !== null ? f.amount(d.balance) : '–'}
                  {d.withheld && Number(d.withheld) > 0 && (
                    <div className="text-xs text-muted-foreground">
                      {t(whKey)} {f.amount(d.withheld)}
                    </div>
                  )}
                </td>
                <td className="px-3 py-1.5 text-right whitespace-nowrap">
                  {d.docType === 'sales_invoice' &&
                    d.balance !== null &&
                    Number(d.balance) > 0 &&
                    Number(p.withholdingRate) > 0 &&
                    Number(d.withheld ?? 0) === 0 && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void act(
                            window.api.call('projects:recordWithholding', {
                              projectId: p.id,
                              invoiceId: d.docId,
                            })
                          )
                        }
                        data-testid={`withhold-${d.docId}`}
                      >
                        {t('projects.wh.record', { tax: t(whKey), rate: p.withholdingRate })}
                      </Button>
                    )}
                  {!projectMade.has(d.docId) && (
                    <Button
                      aria-label={t('projects.unlink')}
                      size="sm"
                      variant="ghost"
                      title={t('projects.unlink')}
                      onClick={() =>
                        void act(
                          window.api.call('projects:unlinkDocument', {
                            projectId: p.id,
                            docType: d.docType,
                            docId: d.docId,
                          })
                        )
                      }
                    >
                      <Unlink className="size-4" aria-hidden />
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-64 flex-1">
          <Combobox
            aria-label={t('projects.linkPick')}
            options={linkable}
            value={linkId}
            onChange={setLinkId}
            placeholder={t('projects.linkPick')}
          />
        </div>
        {construction && picked === 'vendor_bill' && (
          <CategorySelect value={category} onChange={setCategory} />
        )}
        <Button
          variant="outline"
          disabled={!linkId}
          onClick={async () => {
            const [docType, docId] = linkId.split(':') as ['sales_invoice' | 'vendor_bill', string]
            if (
              await act(
                window.api.call('projects:linkDocument', {
                  projectId: p.id,
                  docType,
                  docId,
                  ...(construction && docType === 'vendor_bill' ? { category } : {}),
                })
              )
            )
              setLinkId('')
          }}
          data-testid="project-link"
        >
          <Link2 className="size-4" aria-hidden />
          {t('projects.link')}
        </Button>
      </div>
      {Number(p.withholdingRate) > 0 && (
        <p className="text-xs text-muted-foreground">
          {t(construction ? 'projects.wh.hint42' : 'projects.wh.hint23')}
        </p>
      )}
    </div>
  )
}
