/**
 * Payroll (module `payroll`, admins only): monthly runs, employees and
 * BPJS settings. Every figure is computed in main (`src/main/payroll`).
 */

import { Button } from '@renderer/components/ui/button'
import { askDelete, askVoid, confirmAction } from '@renderer/components/ui/confirm-host'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { MonthInput } from '@renderer/components/ui/month-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { escapeHtml, printDocumentHtml } from '@renderer/lib/documentTemplateEngine'
import { dateInputToEpochSeconds, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { saveFile } from '@renderer/lib/saveFile'
import { Field } from '@renderer/pages/shared/Field'
import { useRegion } from '@renderer/state/Region'
import type { CashAccountInfo } from '@shared/ipc-modules/bank'
import type {
  EmployeeInfo,
  EmployeeLoanInfo,
  PayrollConfigInfo,
  PayrollLineInfo,
  PayrollRunInfo,
} from '@shared/ipc-modules/payroll'
import { Download, Pencil, Plus, Printer, Trash2, Wallet } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { PayrollSchemeEditor } from './PayrollSchemeEditor'

const PTKP = ['TK/0', 'TK/1', 'TK/2', 'TK/3', 'K/0', 'K/1', 'K/2', 'K/3'] as const

function thisMonth(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function useFail() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  return useCallback(
    (message: string) =>
      toast?.({ title: t('payroll.failed'), description: message, variant: 'destructive' }),
    [t, toast]
  )
}

export function PayrollPage() {
  const t = useT()
  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6"
      data-testid="payroll-page"
    >
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">{t('nav.payroll')}</h1>
        <p className="text-sm text-muted-foreground">{t('payroll.desc')}</p>
      </header>
      <Tabs defaultValue="runs" className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="runs" data-testid="payroll-tab-runs">
            {t('payroll.tab.runs')}
          </TabsTrigger>
          <TabsTrigger value="employees" data-testid="payroll-tab-employees">
            {t('payroll.tab.employees')}
          </TabsTrigger>
          <TabsTrigger value="kasbon" data-testid="payroll-tab-kasbon">
            {t('payroll.tab.kasbon')}
          </TabsTrigger>
          <TabsTrigger value="settings" data-testid="payroll-tab-settings">
            {t('payroll.tab.settings')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="runs" className="mt-3 flex min-h-0 flex-1 flex-col">
          <RunsTab />
        </TabsContent>
        <TabsContent value="employees" className="mt-3 flex min-h-0 flex-1 flex-col">
          <EmployeesTab />
        </TabsContent>
        <TabsContent value="kasbon" className="mt-3 flex min-h-0 flex-1 flex-col">
          <KasbonTab />
        </TabsContent>
        <TabsContent value="settings" className="mt-3">
          <SettingsTab />
        </TabsContent>
      </Tabs>
    </div>
  )
}

// ── Runs ────────────────────────────────────────────────────────────────

function RunsTab() {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const [runs, setRuns] = useState<Array<Omit<PayrollRunInfo, 'lines'> & { employees: number }>>([])
  const [period, setPeriod] = useState(thisMonth())
  const [openId, setOpenId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await window.api.call('payroll:listRuns', {})
    if (res.ok) setRuns(res.runs)
    else fail(plainError(res))
  }, [fail])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('payroll.period')}>
          <MonthInput
            value={period}
            onValueChange={setPeriod}
            className="w-44"
            data-testid="payroll-period"
          />
        </Field>
        <Button
          onClick={async () => {
            const res = await window.api.call('payroll:createRun', { period })
            if (!res.ok) {
              fail(
                res.message.includes('no_active_employees')
                  ? t('payroll.noEmployees')
                  : plainError(res)
              )
              return
            }
            await load()
            setOpenId(res.run.id)
          }}
          data-testid="payroll-new-run"
        >
          <Plus className="size-4" aria-hidden />
          {t('payroll.newRun')}
        </Button>
      </div>
      <div className="min-h-48 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm" data-testid="payroll-runs">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('payroll.period')}</th>
              <th className="px-3 py-2">{t('payroll.status')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.employees')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.earnings')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.taxColumn')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.netPay')}</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 && (
              <TableEmptyRow
                colSpan={6}
                icon={Wallet}
                title={t('payroll.noRuns')}
                hint={t('payroll.noRunsHint')}
                testId="payroll-empty"
              />
            )}
            {runs.map((r) => (
              <tr
                key={r.id}
                className="cursor-pointer border-t hover:bg-muted/50"
                onClick={() => setOpenId(r.id)}
                data-testid={`payroll-run-${r.period}`}
              >
                <td className="px-3 py-2 font-mono">{r.period}</td>
                <td className="px-3 py-2">{t(`payroll.state.${r.status}`)}</td>
                <td className="px-3 py-2 text-right">{r.employees}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(r.totals.earnings)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(r.totals.pph21)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(r.totals.netPay)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <RunDialog id={openId} onClose={() => setOpenId(null)} onChanged={load} />
    </div>
  )
}

function RunDialog(props: {
  id: string | null
  onClose: () => void
  onChanged: () => Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const { country } = useRegion()
  const isId = country === 'ID'
  const [run, setRun] = useState<PayrollRunInfo | null>(null)
  const [cash, setCash] = useState<CashAccountInfo[]>([])
  const [payFrom, setPayFrom] = useState('1110')
  const [editing, setEditing] = useState<PayrollLineInfo | null>(null)
  const { id, onChanged } = props

  const load = useCallback(async () => {
    if (!id) return
    const res = await window.api.call('payroll:getRun', { id })
    if (res.ok) setRun(res.run)
    else fail(plainError(res))
  }, [id, fail])

  useEffect(() => {
    setRun(null)
    void load()
    void window.api.call('cashAccounts:list', {}).then((r) => r.ok && setCash(r.accounts))
  }, [load])

  async function act(p: Promise<{ ok: true } | { ok: false; message: string; code: string }>) {
    const res = await p
    if (!res.ok) {
      fail(res.code === 'PERIOD_CLOSED' ? t('payroll.periodClosed') : plainError(res))
      return false
    }
    await onChanged()
    return true
  }

  function download(name: string, rows: string[][]) {
    const csv = rows
      .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\r\n')
    void saveFile(new Blob([`﻿${csv}`], { type: 'text/csv' }), name)
  }

  function exportPph21() {
    if (!run) return
    download(`pph21-${run.period}.csv`, [
      ['employee_code', 'name', 'ptkp', 'ter_category', 'ter_rate', 'gross', 'pph21'],
      ...run.lines.map((l) => [
        l.employeeCode,
        l.employeeName,
        l.ptkpStatus,
        l.terCategory,
        l.terRate === null ? 'Pasal 17' : String(l.terRate),
        l.taxableGross,
        l.pph21,
      ]),
    ])
  }

  /** Bulk salary transfer: one row per employee with their bank account. */
  async function exportBank() {
    if (!run) return
    const res = await window.api.call('payroll:listEmployees', {})
    const byId = new Map((res.ok ? res.employees : []).map((e) => [e.id, e]))
    download(`transfer-gaji-${run.period}.csv`, [
      ['no', 'nama', 'bank', 'no_rekening', 'jumlah', 'berita'],
      ...run.lines
        .filter((l) => Number(l.netPay) > 0)
        .map((l, i) => {
          const e = byId.get(l.employeeId)
          return [
            String(i + 1),
            l.employeeName,
            e?.bankName ?? '',
            e?.bankAccount ?? '',
            l.netPay,
            `Gaji ${run.period}`,
          ]
        }),
    ])
  }

  async function printSlip(l: PayrollLineInfo) {
    if (!run) return
    const profile = await window.api.getCompanyProfile({}).catch(() => null)
    const company = profile && 'profile' in profile && profile.ok ? profile.profile.name : ''
    const row = (k: string, v: string) =>
      `<tr><td>${escapeHtml(k)}</td><td class="r">${escapeHtml(v)}</td></tr>`
    const neg = (v: string) => `−${f.amount(v)}`
    const opt = (cond: boolean, k: string, v: string) => (cond ? row(k, v) : '')
    const prorate =
      l.prorateDays !== null ? ` (${l.prorateDays}/${l.monthDays} ${t('payroll.days')})` : ''
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(l.employeeName)} ${run.period}</title>
<style>body{font-family:Arial,sans-serif;font-size:12px;margin:24px;max-width:540px}h1{font-size:16px;margin:0}
h2{font-size:12px;margin:12px 0 0;color:#555;text-transform:uppercase}
table{width:100%;border-collapse:collapse;margin-top:4px}td{padding:3px 0;border-bottom:1px solid #eee}.r{text-align:right}
.b td{font-weight:bold;border-top:1px solid #000}</style></head><body>
<h1>${escapeHtml(company)}</h1><div>${escapeHtml(t('payroll.slip.title'))} ${escapeHtml(run.period)}</div>
<div>${escapeHtml(l.employeeCode)} · ${escapeHtml(l.employeeName)}${isId ? ` (${escapeHtml(l.ptkpStatus)})` : ''}</div>
<h2>${escapeHtml(t('payroll.slip.earnings'))}</h2><table>
${row(t('payroll.salary') + prorate, f.amount(l.salary))}
${l.allowances.map((a) => row(`${a.name}${a.kind === 'daily' ? ` (${t('payroll.perDay')})` : ''}`, f.amount(a.amount))).join('')}
${opt(Number(l.allowance) > l.allowances.filter((a) => a.kind === 'fixed').reduce((s, a) => s + Number(a.amount), 0), t('payroll.otherAllowance'), f.amount(String(Number(l.allowance) - l.allowances.filter((a) => a.kind === 'fixed').reduce((s, a) => s + Number(a.amount), 0))))}
${opt(Number(l.overtimePay) > 0, t('payroll.overtimeCalc'), f.amount(l.overtimePay))}
${opt(Number(l.overtime) > 0, t('payroll.overtime'), f.amount(l.overtime))}
${opt(Number(l.bonus) > 0, t('payroll.bonus'), f.amount(l.bonus))}
${opt(Number(l.thr) > 0, 'THR', f.amount(l.thr))}
${opt(Number(l.unpaidDeduction) > 0, t('payroll.unpaidLine', { days: l.unpaidDays }), neg(l.unpaidDeduction))}
<tr class="b"><td>${escapeHtml(t('payroll.earnings'))}</td><td class="r">${escapeHtml(f.amount(l.earnings))}</td></tr>
</table><h2>${escapeHtml(t('payroll.slip.deductions'))}</h2><table>
${opt(Number(l.kesEmployee) > 0, 'BPJS Kesehatan (1%)', neg(l.kesEmployee))}
${opt(Number(l.jhtEmployee) > 0, 'BPJS JHT (2%)', neg(l.jhtEmployee))}
${opt(Number(l.jpEmployee) > 0, 'BPJS JP (1%)', neg(l.jpEmployee))}
${row(`${t('payroll.taxColumn')}${!isId ? '' : l.terRate === null ? ' (Pasal 17)' : ` (TER ${l.terCategory} ${l.terRate}%)`}`, neg(l.pph21))}
${opt(Number(l.loanDeduction) > 0, t('payroll.kasbon'), neg(l.loanDeduction))}
${opt(Number(l.otherDeduction) > 0, t('payroll.otherDeduction'), neg(l.otherDeduction))}
<tr class="b"><td>${escapeHtml(t('payroll.netPay'))}</td><td class="r">${escapeHtml(f.amount(l.netPay))}</td></tr>
</table>
${Number(l.leaveDays) > 0 || Number(l.unpaidDays) > 0 ? `<p>${escapeHtml(t('payroll.slip.attendance', { leave: l.leaveDays, unpaid: l.unpaidDays, left: String(Number(l.leaveBalance) - Number(l.leaveDays)) }))}</p>` : ''}
</body></html>`
    await printDocumentHtml(html, `${l.employeeName} ${run.period}`)
  }

  const draft = run?.status === 'draft'
  const sum = (...v: string[]) => f.amount(String(v.reduce((s, x) => s + Number(x || 0), 0)))
  /** One column of the table, added up over every employee. */
  const total = (of: (l: PayrollLineInfo) => string[]) => sum(...(run?.lines ?? []).flatMap(of))

  /** Paying moves money and books the month, so say how much, from where and when. */
  async function post(r: PayrollRunInfo) {
    const account = cash.find((a) => a.code === payFrom)
    const [year = 0, month = 0] = r.period.split('-').map(Number)
    const yes = await confirmAction({
      title: t('payroll.postAsk.title', { period: r.period }),
      body: t('payroll.postAsk.body', {
        amount: f.amount(r.totals.netPay),
        account: account ? accountName(account.code, account.name) : payFrom,
        // `payroll:postRun` dates the entry on the last day of the month.
        date: f.date(new Date(year, month, 0)),
      }),
      confirm: t('payroll.post'),
      variant: 'default',
    })
    if (!yes) return
    if (await act(window.api.call('payroll:postRun', { runId: r.id, cashAccountCode: payFrom })))
      await load()
  }

  return (
    <Dialog open={id !== null} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle>
            {t('payroll.run')} {run?.period}
          </DialogTitle>
          <DialogDescription>{run && t(`payroll.state.${run.status}`)}</DialogDescription>
        </DialogHeader>
        {run && (
          <div className="-mx-6 min-h-0 flex-1 overflow-auto px-6">
            <table className="w-full text-sm" data-testid="payroll-lines">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-2">{t('payroll.employee')}</th>
                  <th className="py-2 text-right">{t('payroll.salaryAllow')}</th>
                  <th className="py-2 text-right">{t('payroll.overtime')}</th>
                  <th className="py-2 text-right">{t('payroll.bonusThr')}</th>
                  <th className="py-2 text-right">{t('payroll.cuts')}</th>
                  {isId && <th className="py-2 text-right">BPJS</th>}
                  <th className="py-2 text-right">{t('payroll.taxColumn')}</th>
                  <th className="py-2 text-right">{t('payroll.netPay')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {run.lines.map((l) => (
                  <tr
                    key={l.id}
                    className="border-t"
                    data-testid={`payroll-line-${l.employeeCode}`}
                  >
                    <td className="py-1.5">
                      <div>{l.employeeName}</div>
                      <div className="text-xs text-muted-foreground">
                        {isId && `${l.ptkpStatus} · `}
                        {l.terRate === null ? 'Pasal 17' : `TER ${l.terCategory} ${l.terRate}%`}
                        {l.prorateDays !== null &&
                          ` · ${t('payroll.prorate', { days: l.prorateDays, month: l.monthDays ?? 0 })}`}
                        {(Number(l.unpaidDays) > 0 || Number(l.leaveDays) > 0) &&
                          ` · ${t('payroll.attendanceShort', { unpaid: l.unpaidDays, leave: l.leaveDays })}`}
                      </div>
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      {sum(l.salary, l.allowance, l.dailyAllowance)}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      {sum(l.overtime, l.overtimePay)}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{sum(l.bonus, l.thr)}</td>
                    <td className="py-1.5 text-right tabular-nums">
                      {sum(l.unpaidDeduction, l.otherDeduction, l.loanDeduction)}
                    </td>
                    {isId && (
                      <td className="py-1.5 text-right tabular-nums">
                        {sum(l.kesEmployee, l.jhtEmployee, l.jpEmployee)}
                      </td>
                    )}
                    <td className="py-1.5 text-right tabular-nums">{f.amount(l.pph21)}</td>
                    <td className="py-1.5 text-right font-medium tabular-nums">
                      {f.amount(l.netPay)}
                    </td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      {draft && (
                        <Button
                          aria-label={t('payroll.editLine')}
                          size="icon"
                          variant="ghost"
                          className="size-8"
                          title={t('payroll.editLine')}
                          onClick={() => setEditing(l)}
                          data-testid={`payroll-edit-${l.employeeCode}`}
                        >
                          <Pencil className="size-4" aria-hidden />
                        </Button>
                      )}
                      <Button
                        aria-label={t('payroll.slip')}
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        title={t('payroll.slip')}
                        onClick={() => void printSlip(l)}
                      >
                        <Printer className="size-4" aria-hidden />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t font-medium">
                <tr>
                  <td className="py-2">{t('payroll.total')}</td>
                  {[
                    total((l) => [l.salary, l.allowance, l.dailyAllowance]),
                    total((l) => [l.overtime, l.overtimePay]),
                    total((l) => [l.bonus, l.thr]),
                    total((l) => [l.unpaidDeduction, l.otherDeduction, l.loanDeduction]),
                  ].map((amount, column) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed columns
                    <td key={column} className="py-2 text-right tabular-nums">
                      {amount}
                    </td>
                  ))}
                  {isId && (
                    <td className="py-2 text-right tabular-nums">
                      {f.amount(run.totals.employeeBpjs)}
                    </td>
                  )}
                  <td className="py-2 text-right tabular-nums">{f.amount(run.totals.pph21)}</td>
                  <td className="py-2 text-right tabular-nums" data-testid="payroll-net-total">
                    {f.amount(run.totals.netPay)}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
            {isId && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('payroll.employerBpjs', { amount: f.amount(run.totals.employerBpjs) })}
              </p>
            )}
          </div>
        )}
        <DialogFooter className="flex-wrap gap-2">
          {run && (
            <>
              <Button variant="outline" onClick={exportPph21} data-testid="payroll-export">
                <Download className="size-4" aria-hidden />
                {t('payroll.exportPph21')}
              </Button>
              <Button
                variant="outline"
                onClick={() => void exportBank()}
                data-testid="payroll-bank-file"
              >
                <Download className="size-4" aria-hidden />
                {t('payroll.bankFile')}
              </Button>
            </>
          )}
          {draft && run && (
            <>
              {isId && (
                <Button
                  variant="outline"
                  onClick={async () => {
                    const res = await window.api.call('payroll:calculateThr', { runId: run.id })
                    if (res.ok) {
                      setRun(res.run)
                      await onChanged()
                    } else fail(plainError(res))
                  }}
                  data-testid="payroll-thr"
                >
                  {t('payroll.calcThr')}
                </Button>
              )}
              <Button
                variant="outline"
                onClick={async () => {
                  if (!(await askDelete(run.period, t('payroll.deleteDraftBody')))) return
                  if (await act(window.api.call('payroll:deleteRun', { id: run.id })))
                    props.onClose()
                }}
              >
                {t('payroll.deleteDraft')}
              </Button>
              <Select value={payFrom} onValueChange={setPayFrom}>
                <SelectTrigger
                  aria-label={t('projects.cost.payFrom')}
                  className="w-56"
                  data-testid="payroll-pay-from"
                >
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
              <Button onClick={() => void post(run)} data-testid="payroll-post">
                {t('payroll.post')}
              </Button>
            </>
          )}
          {run?.status === 'posted' && (
            <Button
              variant="outline"
              onClick={async () => {
                if (!(await askVoid(run.period, t('payroll.voidBody')))) return
                if (await act(window.api.call('payroll:voidRun', { id: run.id }))) await load()
              }}
              data-testid="payroll-void"
            >
              {t('payroll.void')}
            </Button>
          )}
        </DialogFooter>
        <LineEditor
          line={editing}
          onClose={() => setEditing(null)}
          onSaved={async (next) => {
            setRun(next)
            setEditing(null)
            await onChanged()
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

const LINE_KEYS = [
  'unpaidDays',
  'leaveDays',
  'otWorkdayHours',
  'otWorkdayDays',
  'otRestdayHours',
  'otRestdayDays',
  'overtime',
  'bonus',
  'thr',
  'loanDeduction',
  'otherDeduction',
] as const
type LineKey = (typeof LINE_KEYS)[number]

/** Edit one employee's month: attendance, overtime, extras and deductions. */
function LineEditor(props: {
  line: PayrollLineInfo | null
  onClose: () => void
  onSaved: (run: PayrollRunInfo) => Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const l = props.line
  const [v, setV] = useState<Record<LineKey, string>>(
    () => Object.fromEntries(LINE_KEYS.map((k) => [k, ''])) as Record<LineKey, string>
  )
  useEffect(() => {
    if (!l) return
    setV(
      Object.fromEntries(LINE_KEYS.map((k) => [k, l[k] === '0' ? '' : l[k]])) as Record<
        LineKey,
        string
      >
    )
  }, [l])
  if (!l) return null
  const num = (k: LineKey) => (
    <Input
      value={v[k]}
      onChange={(e) => setV({ ...v, [k]: e.target.value.replace(/[^\d.]/g, '') })}
      inputMode="decimal"
      className="w-24"
      data-testid={`line-${k}`}
    />
  )
  const money = (k: LineKey) => (
    <MoneyInput
      value={v[k]}
      onChange={(x) => setV({ ...v, [k]: x })}
      currency="base"
      className="w-40"
      data-testid={`line-${k}`}
    />
  )
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {l.employeeName} · {t('payroll.editLine')}
          </DialogTitle>
          <DialogDescription>{t('payroll.line.desc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <section>
            <h3 className="mb-2 text-sm font-semibold">{t('payroll.line.attendance')}</h3>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t('payroll.line.unpaidDays')} hint={t('payroll.line.unpaidHint')}>
                {num('unpaidDays')}
              </Field>
              <Field
                label={t('payroll.line.leaveDays')}
                hint={t('payroll.line.leaveLeft', { days: l.leaveBalance })}
              >
                {num('leaveDays')}
              </Field>
            </div>
          </section>
          <section>
            <h3 className="mb-2 text-sm font-semibold">{t('payroll.line.overtime')}</h3>
            {l.overtimeEligible ? (
              <div className="flex flex-wrap items-end gap-3">
                <Field label={t('payroll.line.otWdHours')}>{num('otWorkdayHours')}</Field>
                <Field label={t('payroll.line.otWdDays')}>{num('otWorkdayDays')}</Field>
                <Field label={t('payroll.line.otRdHours')}>{num('otRestdayHours')}</Field>
                <Field label={t('payroll.line.otRdDays')}>{num('otRestdayDays')}</Field>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t('payroll.line.noOvertime')}</p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">
              {t('payroll.line.otHint', { amount: f.amount(l.overtimePay) })}
            </p>
          </section>
          <section>
            <h3 className="mb-2 text-sm font-semibold">{t('payroll.line.extras')}</h3>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t('payroll.bonus')}>{money('bonus')}</Field>
              <Field label="THR">{money('thr')}</Field>
              <Field label={t('payroll.line.otherOvertime')}>{money('overtime')}</Field>
            </div>
          </section>
          <section>
            <h3 className="mb-2 text-sm font-semibold">{t('payroll.slip.deductions')}</h3>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t('payroll.kasbon')}>{money('loanDeduction')}</Field>
              <Field label={t('payroll.otherDeduction')}>{money('otherDeduction')}</Field>
            </div>
          </section>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            onClick={async () => {
              const body = Object.fromEntries(LINE_KEYS.map((k) => [k, v[k] || '0']))
              const res = await window.api.call('payroll:updateLine', { lineId: l.id, ...body })
              if (res.ok) await props.onSaved(res.run)
              else fail(plainError(res))
            }}
            data-testid="line-save"
          >
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Employees ───────────────────────────────────────────────────────────

type EmployeeDraft = {
  id: string | null
  name: string
  nik: string
  npwp: string
  ptkpStatus: (typeof PTKP)[number]
  position: string
  baseSalary: string
  fixedAllowance: string
  bpjsKesehatan: boolean
  bpjsKetenagakerjaan: boolean
  bankName: string
  bankAccount: string
  joinDate: string
  endDate: string
  isActive: boolean
  overtimeEligible: boolean
  annualLeave: string
  allowances: Array<{ uid: string; name: string; amount: string; kind: 'fixed' | 'daily' }>
}

const NEW_EMPLOYEE: EmployeeDraft = {
  id: null,
  name: '',
  nik: '',
  npwp: '',
  ptkpStatus: 'TK/0',
  position: '',
  baseSalary: '',
  fixedAllowance: '',
  bpjsKesehatan: true,
  bpjsKetenagakerjaan: true,
  bankName: '',
  bankAccount: '',
  joinDate: '',
  endDate: '',
  isActive: true,
  overtimeEligible: true,
  annualLeave: '12',
  allowances: [],
}

function EmployeesTab() {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const region = useRegion()
  const isId = region.country === 'ID'
  const [employees, setEmployees] = useState<EmployeeInfo[]>([])
  const [draft, setDraft] = useState<EmployeeDraft | null>(null)

  const load = useCallback(async () => {
    const res = await window.api.call('payroll:listEmployees', {})
    if (res.ok) setEmployees(res.employees)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function save() {
    if (!draft) return
    if (!draft.name.trim() || !draft.baseSalary) {
      fail(t('payroll.emp.invalid'))
      return
    }
    const toEpoch = (d: string) =>
      d ? Math.floor(new Date(`${d}T12:00:00+07:00`).getTime() / 1000) : null
    const endDate = toEpoch(draft.endDate)
    const fields = {
      name: draft.name.trim(),
      nik: draft.nik || null,
      npwp: draft.npwp || null,
      ptkpStatus: draft.ptkpStatus,
      position: draft.position || null,
      baseSalary: draft.baseSalary,
      fixedAllowance: draft.fixedAllowance || '0',
      bpjsKesehatan: draft.bpjsKesehatan,
      bpjsKetenagakerjaan: draft.bpjsKetenagakerjaan,
      bankName: draft.bankName || null,
      bankAccount: draft.bankAccount || null,
      joinDate: toEpoch(draft.joinDate),
      endDate,
      overtimeEligible: draft.overtimeEligible,
      annualLeave: draft.annualLeave || '0',
      allowances: draft.allowances
        .filter((a) => a.name.trim())
        .map((a) => ({ name: a.name.trim(), amount: a.amount || '0', kind: a.kind })),
    }
    const res =
      draft.id === null
        ? await window.api.call('payroll:createEmployee', fields)
        : await window.api.call('payroll:updateEmployee', {
            ...fields,
            id: draft.id,
            isActive: draft.isActive,
          })
    if (!res.ok) {
      fail(plainError(res))
      return
    }
    setDraft(null)
    await load()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div>
        <Button onClick={() => setDraft({ ...NEW_EMPLOYEE })} data-testid="payroll-new-employee">
          <Plus className="size-4" aria-hidden />
          {t('payroll.emp.new')}
        </Button>
      </div>
      <div className="min-h-48 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm" data-testid="payroll-employees">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('payroll.emp.code')}</th>
              <th className="px-3 py-2">{t('payroll.employee')}</th>
              {isId && <th className="px-3 py-2">PTKP</th>}
              <th className="px-3 py-2 text-right">{t('payroll.salary')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.allowance')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.emp.leaveLeft')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.kasbon')}</th>
              {isId && <th className="px-3 py-2">BPJS</th>}
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => (
              <tr
                key={e.id}
                className={
                  e.isActive
                    ? 'cursor-pointer border-t hover:bg-muted/50'
                    : 'cursor-pointer border-t text-muted-foreground'
                }
                onClick={() =>
                  setDraft({
                    id: e.id,
                    name: e.name,
                    nik: e.nik ?? '',
                    npwp: e.npwp ?? '',
                    ptkpStatus: e.ptkpStatus,
                    position: e.position ?? '',
                    baseSalary: e.baseSalary,
                    fixedAllowance: e.fixedAllowance,
                    bpjsKesehatan: e.bpjsKesehatan,
                    bpjsKetenagakerjaan: e.bpjsKetenagakerjaan,
                    bankName: e.bankName ?? '',
                    bankAccount: e.bankAccount ?? '',
                    joinDate: e.joinDate
                      ? new Date(e.joinDate * 1000).toISOString().slice(0, 10)
                      : '',
                    endDate: e.endDate ? new Date(e.endDate * 1000).toISOString().slice(0, 10) : '',
                    isActive: e.isActive,
                    overtimeEligible: e.overtimeEligible,
                    annualLeave: e.annualLeave,
                    allowances: e.allowances.map((a) => ({ ...a, uid: crypto.randomUUID() })),
                  })
                }
                data-testid={`payroll-employee-${e.code}`}
              >
                <td className="px-3 py-2 font-mono">{e.code}</td>
                <td className="px-3 py-2">
                  {e.name}
                  {e.position && (
                    <span className="ml-2 text-xs text-muted-foreground">{e.position}</span>
                  )}
                </td>
                {isId && <td className="px-3 py-2">{e.ptkpStatus}</td>}
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(e.baseSalary)}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {f.amount(
                    String(
                      e.allowances
                        .filter((a) => a.kind === 'fixed')
                        .reduce((s, a) => s + Number(a.amount), Number(e.fixedAllowance))
                    )
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {Number(e.annualLeave) - Number(e.leaveTaken)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {Number(e.loanOutstanding) > 0 ? f.amount(e.loanOutstanding) : '–'}
                </td>
                {isId && (
                  <td className="px-3 py-2 text-xs">
                    {[e.bpjsKesehatan && 'Kes', e.bpjsKetenagakerjaan && 'TK']
                      .filter(Boolean)
                      .join(' · ') || '–'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Dialog open={draft !== null} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{draft?.id ? t('payroll.emp.edit') : t('payroll.emp.new')}</DialogTitle>
            <DialogDescription>{t('payroll.emp.desc')}</DialogDescription>
          </DialogHeader>
          {draft && (
            <div className="-mx-6 grid min-h-0 flex-1 gap-3 overflow-y-auto px-6 sm:grid-cols-2">
              <Field label={t('payroll.employee')} required className="sm:col-span-2">
                <Input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  data-testid="emp-name"
                />
              </Field>
              {isId && (
                <>
                  <Field label="NIK">
                    <Input
                      value={draft.nik}
                      onChange={(e) =>
                        setDraft({ ...draft, nik: e.target.value.replace(/\D/g, '') })
                      }
                    />
                  </Field>
                  <Field label={region.taxIdLabel}>
                    <Input
                      value={draft.npwp}
                      onChange={(e) => setDraft({ ...draft, npwp: e.target.value })}
                    />
                  </Field>
                  <Field label={t('payroll.emp.ptkp')} hint={t('payroll.emp.ptkpHint')}>
                    {(p) => (
                      <Select
                        value={draft.ptkpStatus}
                        onValueChange={(v) =>
                          setDraft({ ...draft, ptkpStatus: v as EmployeeDraft['ptkpStatus'] })
                        }
                      >
                        <SelectTrigger id={p.id} data-testid="emp-ptkp">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {PTKP.map((s) => (
                            <SelectItem key={s} value={s}>
                              {s}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                </>
              )}
              <Field label={t('payroll.emp.position')}>
                <Input
                  value={draft.position}
                  onChange={(e) => setDraft({ ...draft, position: e.target.value })}
                />
              </Field>
              <Field label={t('payroll.salary')} required>
                <MoneyInput
                  value={draft.baseSalary}
                  onChange={(v) => setDraft({ ...draft, baseSalary: v })}
                  currency="base"
                  data-testid="emp-salary"
                />
              </Field>
              <Field label={t('payroll.otherAllowance')} hint={t('payroll.emp.allowanceHint')}>
                <MoneyInput
                  value={draft.fixedAllowance}
                  onChange={(v) => setDraft({ ...draft, fixedAllowance: v })}
                  currency="base"
                />
              </Field>
              <div className="space-y-2 sm:col-span-2">
                <p className="text-sm font-medium">{t('payroll.emp.allowances')}</p>
                {draft.allowances.map((a, i) => (
                  <div key={a.uid} className="flex items-center gap-2">
                    <Input
                      aria-label={`${t('payroll.scheme.item.name')} ${i + 1}`}
                      value={a.name}
                      placeholder={t('payroll.emp.allowanceName')}
                      onChange={(e) => {
                        const list = [...draft.allowances]
                        list[i] = { ...a, name: e.target.value }
                        setDraft({ ...draft, allowances: list })
                      }}
                      className="flex-1"
                    />
                    <MoneyInput
                      aria-label={`${t('payroll.scheme.item.amount')} ${i + 1}`}
                      value={a.amount}
                      onChange={(v) => {
                        const list = [...draft.allowances]
                        list[i] = { ...a, amount: v }
                        setDraft({ ...draft, allowances: list })
                      }}
                      currency="base"
                      className="w-36"
                    />
                    <Select
                      value={a.kind}
                      onValueChange={(v) => {
                        const list = [...draft.allowances]
                        list[i] = { ...a, kind: v as 'fixed' | 'daily' }
                        setDraft({ ...draft, allowances: list })
                      }}
                    >
                      <SelectTrigger
                        aria-label={`${t('payroll.scheme.item.kind')} ${i + 1}`}
                        className="w-36"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="fixed">{t('payroll.emp.kind.fixed')}</SelectItem>
                        <SelectItem value="daily">{t('payroll.emp.kind.daily')}</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      aria-label={`${t('common.delete')} ${a.name}`.trim()}
                      size="icon"
                      variant="ghost"
                      className="size-8"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          allowances: draft.allowances.filter((_, k) => k !== i),
                        })
                      }
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </div>
                ))}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      allowances: [
                        ...draft.allowances,
                        { uid: crypto.randomUUID(), name: '', amount: '', kind: 'fixed' },
                      ],
                    })
                  }
                  data-testid="emp-add-allowance"
                >
                  <Plus className="size-4" aria-hidden />
                  {t('payroll.emp.addAllowance')}
                </Button>
                <p className="text-xs text-muted-foreground">{t('payroll.emp.allowancesHint')}</p>
              </div>
              <Field label={t('payroll.emp.joinDate')} hint={t('payroll.emp.joinDateHint')}>
                <Input
                  type="date"
                  value={draft.joinDate}
                  onChange={(e) => setDraft({ ...draft, joinDate: e.target.value })}
                />
              </Field>
              <Field label={t('payroll.emp.annualLeave')}>
                <Input
                  value={draft.annualLeave}
                  onChange={(e) =>
                    setDraft({ ...draft, annualLeave: e.target.value.replace(/[^\d.]/g, '') })
                  }
                  inputMode="decimal"
                />
              </Field>
              <label className="flex items-center gap-2 text-sm sm:col-span-2">
                <input
                  type="checkbox"
                  checked={draft.overtimeEligible}
                  onChange={(e) => setDraft({ ...draft, overtimeEligible: e.target.checked })}
                />
                {t('payroll.emp.overtimeEligible')}
              </label>
              {isId && (
                <>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.bpjsKesehatan}
                      onChange={(e) => setDraft({ ...draft, bpjsKesehatan: e.target.checked })}
                    />
                    BPJS Kesehatan
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.bpjsKetenagakerjaan}
                      onChange={(e) =>
                        setDraft({ ...draft, bpjsKetenagakerjaan: e.target.checked })
                      }
                    />
                    BPJS Ketenagakerjaan
                  </label>
                </>
              )}
              <Field label={t('payroll.emp.bank')}>
                <Input
                  value={draft.bankName}
                  onChange={(e) => setDraft({ ...draft, bankName: e.target.value })}
                />
              </Field>
              <Field label={t('payroll.emp.bankAccount')}>
                <Input
                  value={draft.bankAccount}
                  onChange={(e) => setDraft({ ...draft, bankAccount: e.target.value })}
                  className="font-mono"
                />
              </Field>
              <Field label={t('payroll.emp.endDate')} hint={t('payroll.emp.endDateHint')}>
                <Input
                  type="date"
                  value={draft.endDate}
                  onChange={(e) => setDraft({ ...draft, endDate: e.target.value })}
                />
              </Field>
              {draft.id && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.isActive}
                    onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
                  />
                  {t('payroll.emp.active')}
                </label>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void save()} data-testid="emp-save">
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

// ── BPJS settings ───────────────────────────────────────────────────────

const CONFIG_FIELDS: ReadonlyArray<{
  key: keyof PayrollConfigInfo
  money?: boolean
}> = [
  { key: 'kesEmployer' },
  { key: 'kesEmployee' },
  { key: 'kesCap', money: true },
  { key: 'jhtEmployer' },
  { key: 'jhtEmployee' },
  { key: 'jpEmployer' },
  { key: 'jpEmployee' },
  { key: 'jpCap', money: true },
  { key: 'jkk' },
  { key: 'jkm' },
  { key: 'workDaysPerMonth' },
  { key: 'overtimeDivisor' },
]

function SettingsTab() {
  const t = useT()
  const fail = useFail()
  const toast = useOptionalToast()?.toast
  const { country } = useRegion()
  const isId = country === 'ID'
  const [config, setConfig] = useState<PayrollConfigInfo | null>(null)

  useEffect(() => {
    if (!isId) return
    void window.api.call('payroll:getConfig', {}).then((r) => r.ok && setConfig(r.config))
  }, [isId])

  if (!isId) {
    return (
      <div className="space-y-3" data-testid="payroll-settings">
        <PayrollSchemeEditor />
      </div>
    )
  }
  if (!config) return null
  return (
    <div className="space-y-3" data-testid="payroll-settings">
      <p className="text-sm text-muted-foreground">{t('payroll.settings.desc')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        {CONFIG_FIELDS.map((fld) => (
          <Field key={fld.key} label={t(`payroll.rate.${fld.key}`)}>
            {fld.money ? (
              <MoneyInput
                value={config[fld.key]}
                onChange={(v) => setConfig({ ...config, [fld.key]: v || '0' })}
                currency="base"
              />
            ) : (
              <Input
                value={config[fld.key]}
                onChange={(e) =>
                  setConfig({ ...config, [fld.key]: e.target.value.replace(/[^\d.]/g, '') })
                }
                inputMode="decimal"
              />
            )}
          </Field>
        ))}
      </div>
      <Button
        onClick={async () => {
          const res = await window.api.call('payroll:setConfig', config)
          if (res.ok) {
            setConfig(res.config)
            toast?.({ title: t('payroll.settings.saved') })
          } else fail(plainError(res))
        }}
        data-testid="payroll-settings-save"
      >
        {t('common.save')}
      </Button>
      <PayrollSchemeEditor />
    </div>
  )
}

// ── Kasbon ──────────────────────────────────────────────────────────────

function KasbonTab() {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const [loans, setLoans] = useState<EmployeeLoanInfo[]>([])
  const [employees, setEmployees] = useState<EmployeeInfo[]>([])
  const [cash, setCash] = useState<CashAccountInfo[]>([])
  const [form, setForm] = useState({
    employeeId: '',
    date: new Date().toISOString().slice(0, 10),
    amount: '',
    installment: '',
    note: '',
    cashAccountCode: '1100',
  })

  const load = useCallback(async () => {
    const res = await window.api.call('payroll:listLoans', {})
    if (res.ok) setLoans(res.loans)
  }, [])

  useEffect(() => {
    void load()
    void window.api.call('payroll:listEmployees', {}).then((r) => r.ok && setEmployees(r.employees))
    void window.api.call('cashAccounts:list', {}).then((r) => r.ok && setCash(r.accounts))
  }, [load])

  const active = employees.filter((e) => e.isActive)
  const who = form.employeeId || active[0]?.id || ''

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="payroll-kasbon">
      <p className="text-sm text-muted-foreground">{t('payroll.loan.desc')}</p>
      <div className="flex flex-wrap items-end gap-2 rounded-md border p-3">
        <Field label={t('payroll.employee')}>
          {(fp) => (
            <Select value={who} onValueChange={(v) => setForm({ ...form, employeeId: v })}>
              <SelectTrigger id={fp.id} className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {active.map((e) => (
                  <SelectItem key={e.id} value={e.id}>
                    {e.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <Field label={t('payroll.loan.date')}>
          <Input
            type="date"
            value={form.date}
            onChange={(e) => setForm({ ...form, date: e.target.value })}
          />
        </Field>
        <Field label={t('payroll.loan.amount')}>
          <MoneyInput
            value={form.amount}
            onChange={(v) => setForm({ ...form, amount: v })}
            currency="base"
            className="w-36"
            data-testid="loan-amount"
          />
        </Field>
        <Field label={t('payroll.loan.installment')}>
          <MoneyInput
            value={form.installment}
            onChange={(v) => setForm({ ...form, installment: v })}
            currency="base"
            className="w-36"
            data-testid="loan-installment"
          />
        </Field>
        <Field label={t('payroll.loan.from')}>
          {(fp) => (
            <Select
              value={form.cashAccountCode}
              onValueChange={(v) => setForm({ ...form, cashAccountCode: v })}
            >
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
        <Field label={t('payroll.loan.note')} className="min-w-40 flex-1">
          <Input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
        </Field>
        <Button
          disabled={!who || !form.amount || !form.installment}
          onClick={async () => {
            const res = await window.api.call('payroll:createLoan', {
              employeeId: who,
              date: dateInputToEpochSeconds(form.date) ?? 0,
              amount: form.amount,
              installment: form.installment,
              note: form.note.trim() || null,
              cashAccountCode: form.cashAccountCode,
            })
            if (!res.ok) {
              fail(plainError(res))
              return
            }
            setForm({ ...form, amount: '', installment: '', note: '' })
            await load()
          }}
          data-testid="loan-add"
        >
          {t('payroll.loan.add')}
        </Button>
      </div>
      <div className="min-h-48 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('payroll.loan.date')}</th>
              <th className="px-3 py-2">{t('payroll.employee')}</th>
              <th className="px-3 py-2">{t('payroll.loan.note')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.loan.amount')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.loan.installment')}</th>
              <th className="px-3 py-2 text-right">{t('payroll.loan.outstanding')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {loans.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                  {t('payroll.loan.empty')}
                </td>
              </tr>
            )}
            {loans.map((l) => (
              <tr
                key={l.id}
                className={l.voided ? 'border-t text-muted-foreground line-through' : 'border-t'}
              >
                <td className="px-3 py-1.5">{f.date(l.date * 1000)}</td>
                <td className="px-3 py-1.5">{l.employeeName}</td>
                <td className="px-3 py-1.5">{l.note ?? '–'}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(l.amount)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(l.installment)}</td>
                <td className="px-3 py-1.5 text-right font-medium tabular-nums">
                  {f.amount(l.outstanding)}
                </td>
                <td className="px-3 py-1.5 text-right">
                  {!l.voided && Number(l.repaid) === 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        if (!(await askVoid(`${l.employeeName} · ${f.amount(l.amount)}`))) return
                        const res = await window.api.call('payroll:voidLoan', { id: l.id })
                        if (!res.ok) fail(plainError(res))
                        await load()
                      }}
                    >
                      {t('payroll.void')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
