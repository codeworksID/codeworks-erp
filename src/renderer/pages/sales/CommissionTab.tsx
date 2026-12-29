/**
 * Sales commission: salespeople with a commission rate, their
 * customers, commission earned per period (on posted or fully paid
 * invoices, before tax) and paying it out from cash or bank.
 */

import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { askVoid } from '@renderer/components/ui/confirm-host'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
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
import { dateInputToEpochSeconds, useFormatters } from '@renderer/lib/format'
import { todayInput, toEpoch, useAct } from '@renderer/pages/commerce/kit'
import { Field } from '@renderer/pages/shared/Field'
import type { Customer } from '@shared/ipc'
import type { CashAccountInfo } from '@shared/ipc-modules/bank'
import type { CommissionReportInfo, SalespersonInfo } from '@shared/ipc-modules/pricing'
import { Banknote, Pencil, Plus, Undo2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

function monthStartInput(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`
}

export function CommissionTab(props: { customers: readonly Customer[] }) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const [people, setPeople] = useState<SalespersonInfo[]>([])
  const [from, setFrom] = useState(monthStartInput())
  const [to, setTo] = useState(todayInput())
  const [basis, setBasis] = useState<'posted' | 'paid'>('posted')
  const [report, setReport] = useState<CommissionReportInfo | null>(null)
  const [editing, setEditing] = useState<SalespersonInfo | 'new' | null>(null)
  const [paying, setPaying] = useState<{ id: string; name: string; due: string } | null>(null)

  const load = useCallback(async () => {
    const [p, r] = await Promise.all([
      act(window.api.call('commission:listSalespeople', {})),
      act(
        window.api.call('commission:report', {
          from: dateInputToEpochSeconds(from) ?? 0,
          to: dateInputToEpochSeconds(to, { endOfDay: true }) ?? 0,
          basis,
        })
      ),
    ])
    if (p) setPeople(p.salespeople)
    if (r) setReport(r.report)
  }, [act, from, to, basis])
  useEffect(() => {
    void load()
  }, [load])

  const nameOf = new Map(people.map((p) => [p.id, p.name]))

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto" data-testid="commission-tab">
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold">{t('commerce.cm.people')}</h3>
            <p className="text-xs text-muted-foreground">{t('commerce.cm.intro')}</p>
          </div>
          <Button
            type="button"
            size="sm"
            onClick={() => setEditing('new')}
            data-testid="salesperson-new"
          >
            <Plus className="h-4 w-4" />
            {t('commerce.cm.add')}
          </Button>
        </div>
        <div className="flex flex-wrap gap-2">
          {people.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setEditing(p)}
              className="flex items-center gap-2 rounded-md border px-3 py-2 text-left text-sm hover:bg-muted/50"
            >
              <span className="font-medium">{p.name}</span>
              <span className="text-xs text-muted-foreground">
                {Number(p.commissionRate)}% ·{' '}
                {t('commerce.cm.customerCount', { n: p.customerCount })}
              </span>
              {!p.isActive && <span className="text-xs">({t('commerce.inactive')})</span>}
              <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          ))}
          {people.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('commerce.cm.noPeople')}</p>
          )}
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t('commerce.from')}>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label={t('commerce.to')}>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Field label={t('commerce.cm.basis')}>
            <Select value={basis} onValueChange={(v) => setBasis(v as 'posted' | 'paid')}>
              <SelectTrigger className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="posted">{t('commerce.cm.basisPosted')}</SelectItem>
                <SelectItem value="paid">{t('commerce.cm.basisPaid')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </div>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm" data-testid="commission-summary">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('commerce.cm.salesperson')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.rate')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.invoices')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.sales')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.earned')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.paid')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.due')}</th>
                <th className="w-28" />
              </tr>
            </thead>
            <tbody>
              {(report?.rows ?? []).map((r) => (
                <tr key={r.salespersonId} className="border-t">
                  <td className="px-3 py-2 font-medium">{r.name}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{Number(r.rate)}%</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.invoiceCount}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{f.money(r.sales)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{f.money(r.earned)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{f.money(r.paid)}</td>
                  <td className="px-3 py-2 text-right font-semibold tabular-nums">
                    {f.money(r.due)}
                  </td>
                  <td className="px-2 py-1 text-right">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={Number(r.due) <= 0}
                      onClick={() => setPaying({ id: r.salespersonId, name: r.name, due: r.due })}
                      data-testid={`commission-pay-${r.name}`}
                    >
                      <Banknote className="h-4 w-4" />
                      {t('commerce.cm.pay')}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('commerce.cm.invoiceList')}</h3>
        <p className="text-xs text-muted-foreground">{t('commerce.cm.invoiceHint')}</p>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('commerce.number')}</th>
                <th className="px-3 py-2">{t('commerce.date')}</th>
                <th className="px-3 py-2">{t('commerce.customer')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.base')}</th>
                <th className="w-56 px-3 py-2">{t('commerce.cm.salesperson')}</th>
                <th className="px-3 py-2 text-right">{t('commerce.cm.commission')}</th>
              </tr>
            </thead>
            <tbody>
              {(report?.invoices ?? []).map((i) => (
                <tr key={i.invoiceId} className="border-t">
                  <td className="px-3 py-1.5 font-mono text-xs">{i.documentNumber}</td>
                  <td className="px-3 py-1.5">{f.date(i.issuedAtUtc)}</td>
                  <td className="px-3 py-1.5">{i.customerName}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{f.money(i.base)}</td>
                  <td className="px-2 py-1">
                    <Select
                      value={i.salespersonId ?? 'none'}
                      onValueChange={async (v) => {
                        await act(
                          window.api.call('commission:setInvoiceSalesperson', {
                            invoiceId: i.invoiceId,
                            salespersonId: v === 'none' ? null : v,
                          })
                        )
                        await load()
                      }}
                    >
                      <SelectTrigger aria-label={t('commerce.cm.salesperson')} className="h-8">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">–</SelectItem>
                        {people.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{f.money(i.commission)}</td>
                </tr>
              ))}
              {(report?.invoices.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                    {t('commerce.cm.noInvoices')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {(report?.payouts.length ?? 0) > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{t('commerce.cm.payouts')}</h3>
          <div className="flex flex-col gap-1 text-sm">
            {report?.payouts.map((p) => (
              <div key={p.id} className="flex items-center gap-3">
                <span className={p.voided ? 'text-muted-foreground line-through' : ''}>
                  {f.date(p.paidAtUtc)} · {nameOf.get(p.salespersonId) ?? p.salespersonName} ·{' '}
                  {f.money(p.amount)} · {p.cashAccountCode}
                  {p.note ? ` · ${p.note}` : ''}
                </span>
                {!p.voided && (
                  <Button
                    aria-label={`${t('commerce.cm.voidPayout')}: ${p.salespersonName}`}
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      if (!(await askVoid(p.salespersonName, t('commerce.cm.voidConfirm')))) return
                      await act(window.api.call('commission:voidPayout', { id: p.id }))
                      await load()
                    }}
                  >
                    <Undo2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {editing && (
        <SalespersonDialog
          person={editing === 'new' ? null : editing}
          customers={props.customers}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null)
            await load()
          }}
        />
      )}
      {paying && (
        <PayDialog
          {...paying}
          onClose={() => setPaying(null)}
          onPaid={async () => {
            setPaying(null)
            await load()
          }}
        />
      )}
    </div>
  )
}

function SalespersonDialog(props: {
  person: SalespersonInfo | null
  customers: readonly Customer[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const t = useT()
  const act = useAct()
  const p = props.person
  const [name, setName] = useState(p?.name ?? '')
  const [phone, setPhone] = useState(p?.phone ?? '')
  const [rate, setRate] = useState(p ? String(Number(p.commissionRate)) : '2')
  const [active, setActive] = useState(p?.isActive ?? true)
  const [mine, setMine] = useState<string[]>(p?.customerIds ?? [])
  const [pick, setPick] = useState('')
  const before = new Set(p?.customerIds ?? [])

  const save = async () => {
    const res = await act(
      window.api.call('commission:saveSalesperson', {
        ...(p ? { id: p.id } : {}),
        name: name.trim(),
        phone: phone || null,
        commissionRate: rate || '0',
        isActive: active,
      })
    )
    if (!res) return
    const id = res.salesperson.id
    const added = mine.filter((c) => !before.has(c))
    const removed = [...before].filter((c) => !mine.includes(c))
    if (added.length > 0) {
      await act(
        window.api.call('commission:assignCustomers', { salespersonId: id, customerIds: added })
      )
    }
    if (removed.length > 0) {
      await act(
        window.api.call('commission:assignCustomers', { salespersonId: null, customerIds: removed })
      )
    }
    await props.onSaved()
  }

  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-lg" data-testid="salesperson-dialog">
        <DialogHeader>
          <DialogTitle>{p ? p.name : t('commerce.cm.add')}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('commerce.name')} required className="sm:col-span-2">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="salesperson-name"
            />
          </Field>
          <Field label={t('commerce.phone')}>
            <Input value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
          <Field label={t('commerce.cm.rate')} hint={t('commerce.cm.rateHint')}>
            <Input
              inputMode="decimal"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              data-testid="salesperson-rate"
            />
          </Field>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            {t('commerce.active')}
          </label>
        </div>
        <Field label={t('commerce.cm.customers')} hint={t('commerce.cm.customersHint')}>
          <Combobox
            options={props.customers
              .filter((c) => !mine.includes(c.id))
              .map((c) => ({ value: c.id, label: c.name, description: c.code ?? undefined }))}
            value={pick}
            onChange={(v) => {
              setPick('')
              if (v) setMine((m) => [...m, v])
            }}
            placeholder={t('commerce.pl.addCustomer')}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          {mine.map((id) => (
            <span
              key={id}
              className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-sm"
            >
              {props.customers.find((c) => c.id === id)?.name ?? id}
              <button
                type="button"
                aria-label={t('commerce.remove')}
                onClick={() => setMine((m) => m.filter((x) => x !== id))}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!name.trim()}
            onClick={() => void save()}
            data-testid="salesperson-save"
          >
            {t('commerce.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PayDialog(props: {
  id: string
  name: string
  due: string
  onClose: () => void
  onPaid: () => Promise<void>
}) {
  const t = useT()
  const act = useAct()
  const [amount, setAmount] = useState(props.due)
  const [date, setDate] = useState(todayInput())
  const [accounts, setAccounts] = useState<CashAccountInfo[]>([])
  const [account, setAccount] = useState('1100')
  const [note, setNote] = useState('')

  useEffect(() => {
    void (async () => {
      const res = await act(window.api.call('cashAccounts:list', {}))
      if (res) setAccounts(res.accounts)
    })()
  }, [act])

  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-md" data-testid="commission-pay-dialog">
        <DialogHeader>
          <DialogTitle>{t('commerce.cm.payTitle', { name: props.name })}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3">
          <Field label={t('commerce.amount')}>
            <MoneyInput currency="base" value={amount} onChange={setAmount} />
          </Field>
          <Field label={t('commerce.date')}>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t('commerce.cm.from')}>
            <Select value={account} onValueChange={setAccount}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {accounts.map((a) => (
                  <SelectItem key={a.code} value={a.code}>
                    {a.code} · {accountName(a.code, a.name)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t('commerce.note')}>
            <Input value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!(Number(amount) > 0)}
            data-testid="commission-pay-save"
            onClick={async () => {
              const res = await act(
                window.api.call('commission:pay', {
                  salespersonId: props.id,
                  amount,
                  paidAtUtc: toEpoch(date),
                  cashAccountCode: account,
                  note: note || null,
                })
              )
              if (res) await props.onPaid()
            }}
          >
            {t('commerce.cm.pay')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
