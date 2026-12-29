/**
 * BalancesTab — trial balance as of a date, or one account's ledger.
 *
 *   - No account selected: Neraca Saldo (main-computed, IDR base) with
 *     summary cards and a balanced / difference badge.
 *   - Account selected: ledger rows with running balance and clickable
 *     source documents. Uses `reports:generalLedger` (document links
 *     resolved in main) and falls back to the loaded journal entries.
 *     The closing balance card reads `accounting:getAccountBalance`.
 */

import { DataTable } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import {
  compareDays,
  dateInputToEpochSeconds,
  toDateInputValue,
  useFormatters,
} from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { DateCell, MoneyCell } from '@renderer/pages/shared/Field'
import type {
  Account,
  AccountingGetTrialBalanceResponse,
  AccountType,
  JournalEntry,
} from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { isDebitNormal, normalBalance } from './ChartOfAccountsTab'
import { JournalRefLink } from './JournalRefLink'
import { describeEntry, lineBase } from './JournalTab'

function dec(v: string | null | undefined): Decimal {
  try {
    return new Decimal(v && v.trim() !== '' ? v : '0')
  } catch {
    return new Decimal(0)
  }
}

interface TbRow extends Record<string, unknown> {
  id: string
  code: string
  name: string
  type: AccountType
  debit: string
  credit: string
  balance: string
}

interface LedgerRow extends Record<string, unknown> {
  id: string
  tsUtc: number
  description: string
  refType: string | null
  refId: string | null
  memo: string
  documentNumber: string | null
  linkType: string | null
  linkId: string | null
  debit: string
  credit: string
  running: string
}

export interface BalancesTabProps {
  accounts: readonly Account[]
  entries: readonly JournalEntry[]
  accountId: string
  onAccountChange: (accountId: string) => void
  /** Bumped by the page after every reload so main-side views refetch. */
  dataVersion: number
}

export function BalancesTab({
  accounts,
  entries,
  accountId,
  onAccountChange,
  dataVersion,
}: BalancesTabProps) {
  const t = useT()
  const f = useFormatters()
  const [date, setDate] = useState(() => toDateInputValue(new Date()))
  const [trial, setTrial] = useState<AccountingGetTrialBalanceResponse | null>(null)
  const [balance, setBalance] = useState<string | null>(null)
  const [ledger, setLedger] = useState<LedgerRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [visibleTb, setVisibleTb] = useState<TbRow[]>([])
  const [visibleLedger, setVisibleLedger] = useState<LedgerRow[]>([])

  const asOf = useMemo(
    () => dateInputToEpochSeconds(date, { endOfDay: true }) ?? Math.floor(Date.now() / 1000),
    [date]
  )
  const account = accounts.find((a) => a.id === accountId) ?? null

  // biome-ignore lint/correctness/useExhaustiveDependencies: dataVersion forces a refetch after reloads
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.getTrialBalance({ asOf })
        if (!cancelled) setTrial(res)
      } catch (err) {
        if (!cancelled) setError(plainError(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [asOf, dataVersion])

  // biome-ignore lint/correctness/useExhaustiveDependencies: dataVersion forces a refetch after reloads
  useEffect(() => {
    if (!account) {
      setBalance(null)
      setLedger(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.getAccountBalance({ accountId: account.id, asOf })
        if (!cancelled) {
          // Σdebit − Σcredit → normal direction.
          const raw = dec(res.balance)
          setBalance((isDebitNormal(account.type) ? raw : raw.negated()).toFixed())
        }
      } catch (err) {
        if (!cancelled) setError(plainError(err))
      }
      if (typeof window.api.reportsGeneralLedger !== 'function') {
        if (!cancelled) setLedger(null)
        return
      }
      try {
        const res = await window.api.reportsGeneralLedger({
          accountId: account.id,
          from: 0,
          to: asOf,
        })
        if (cancelled) return
        if (!res.ok) {
          setLedger([])
          setError(plainError(res))
          return
        }
        setLedger(
          res.report.rows.map((r) => ({
            id: r.lineId,
            tsUtc: r.tsUtc,
            description: describeEntry({ memo: r.memo, refType: r.refType }, t),
            refType: r.refType,
            refId: r.refId,
            memo: r.memo,
            documentNumber: r.documentNumber,
            linkType: r.linkType,
            linkId: r.linkId,
            debit: r.debit,
            credit: r.credit,
            running: r.balance,
          }))
        )
      } catch (err) {
        if (cancelled) return
        setLedger([])
        setError(plainError(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [account, asOf, dataVersion, t])

  /** Fallback ledger from the loaded journal entries (IDR base). */
  const localLedger = useMemo<LedgerRow[]>(() => {
    if (!account) return []
    const rows: LedgerRow[] = []
    let running = new Decimal(0)
    // `entries` come newest day first, last entered first within a day.
    const sorted = entries
      .filter((j) => j.tsUtc <= asOf)
      .reverse()
      .sort((a, b) => compareDays(a.tsUtc, b.tsUtc))
    for (const entry of sorted) {
      for (const line of entry.lines) {
        if (line.accountId !== account.id) continue
        const d = lineBase(line.debit, line)
        const c = lineBase(line.credit, line)
        running = isDebitNormal(account.type) ? running.plus(d).minus(c) : running.plus(c).minus(d)
        rows.push({
          id: line.id,
          tsUtc: entry.tsUtc,
          description: describeEntry(entry, t),
          refType: entry.refType,
          refId: entry.refId,
          memo: entry.memo,
          documentNumber: null,
          linkType: null,
          linkId: null,
          debit: d.toFixed(),
          credit: c.toFixed(),
          running: running.toFixed(),
        })
      }
    }
    return rows
  }, [account, entries, asOf, t])

  const ledgerRows = ledger ?? localLedger

  const tbRows = useMemo<TbRow[]>(
    () =>
      (trial?.rows ?? []).map((r) => ({
        id: r.accountId,
        code: r.code,
        name: accountName(r.code, r.name),
        type: r.type,
        debit: r.debit,
        credit: r.credit,
        balance: normalBalance(r.type, r.debit, r.credit).toFixed(),
      })),
    [trial]
  )

  const summary = useMemo(() => {
    let assets = new Decimal(0)
    let liabEq = new Decimal(0)
    for (const r of trial?.rows ?? []) {
      if (r.type === 'asset') assets = assets.plus(dec(r.debit).minus(dec(r.credit)))
      else if (r.type === 'liability' || r.type === 'equity')
        liabEq = liabEq.plus(dec(r.credit).minus(dec(r.debit)))
    }
    const totalDebit = dec(trial?.totalDebit)
    const totalCredit = dec(trial?.totalCredit)
    return {
      assets: assets.toFixed(),
      liabEq: liabEq.toFixed(),
      totalDebit: totalDebit.toFixed(),
      totalCredit: totalCredit.toFixed(),
      diff: totalDebit.minus(totalCredit).abs().toFixed(),
      balanced: trial ? trial.isBalanced : true,
    }
  }, [trial])

  const ledgerTotals = useMemo(() => {
    let d = new Decimal(0)
    let c = new Decimal(0)
    for (const r of ledgerRows) {
      d = d.plus(dec(r.debit))
      c = c.plus(dec(r.credit))
    }
    return { debit: d.toFixed(), credit: c.toFixed() }
  }, [ledgerRows])

  const accountOptions = useMemo(
    () =>
      accounts
        .slice()
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((a) => ({
          value: a.id,
          label: `${a.code} · ${a.name}`,
          description: t(`accounting.types.${a.type}`),
        })),
    [accounts, t]
  )

  const amountCell = useCallback(
    (v: string) =>
      dec(v).isZero() ? <span className="block text-right">–</span> : <MoneyCell value={v} />,
    []
  )

  const tbColumns = useMemo(() => {
    const h = legacyCreateColumnHelper<TbRow & RowData>()
    return [
      h.accessor('code', {
        header: t('accounting.code'),
        size: 90,
        cell: (i) => <span className="font-mono text-xs font-medium">{i.getValue()}</span>,
      }),
      h.accessor('name', { header: t('accounting.name') }),
      h.accessor('type', {
        header: t('accounting.type'),
        size: 120,
        cell: (i) => <Badge variant="outline">{t(`accounting.types.${i.getValue()}`)}</Badge>,
      }),
      h.accessor('debit', {
        header: t('accounting.debit'),
        size: 150,
        meta: { numeric: true },
        cell: (i) => amountCell(i.getValue()),
      }),
      h.accessor('credit', {
        header: t('accounting.credit'),
        size: 150,
        meta: { numeric: true },
        cell: (i) => amountCell(i.getValue()),
      }),
      h.accessor('balance', {
        header: t('accounting.netBalance'),
        size: 160,
        meta: { numeric: true },
        cell: (i) => (
          <MoneyCell
            value={i.getValue()}
            className={cn(
              'font-semibold',
              dec(i.getValue()).isNegative() && 'text-amber-700 dark:text-amber-400'
            )}
          />
        ),
      }),
    ]
  }, [amountCell, t])

  const ledgerColumns = useMemo(() => {
    const h = legacyCreateColumnHelper<LedgerRow & RowData>()
    return [
      h.accessor('tsUtc', {
        header: t('accounting.date'),
        size: 120,
        sortFn: (a, b) =>
          compareDays((a.original as LedgerRow).tsUtc, (b.original as LedgerRow).tsUtc),
        cell: (i) => <DateCell value={i.getValue()} />,
      }),
      h.display({
        id: 'source',
        header: t('accounting.source'),
        size: 190,
        cell: (i) => {
          const r = i.row.original as LedgerRow
          return (
            <JournalRefLink
              refType={r.refType}
              refId={r.refId}
              documentNumber={r.documentNumber}
              linkType={r.linkType}
              linkId={r.linkId}
            />
          )
        },
      }),
      h.accessor('description', {
        header: t('accounting.description'),
        cell: (i) => <span className="line-clamp-1">{i.getValue()}</span>,
      }),
      h.accessor('debit', {
        header: t('accounting.debit'),
        size: 140,
        meta: { numeric: true },
        cell: (i) => amountCell(i.getValue()),
      }),
      h.accessor('credit', {
        header: t('accounting.credit'),
        size: 140,
        meta: { numeric: true },
        cell: (i) => amountCell(i.getValue()),
      }),
      h.accessor('running', {
        header: t('accounting.runningBalance'),
        size: 160,
        meta: { numeric: true },
        cell: (i) => <MoneyCell value={i.getValue()} className="font-semibold" />,
      }),
    ]
  }, [amountCell, t])

  const tbReport = useMemo<ReportColumn<TbRow>[]>(
    () => [
      { header: t('accounting.code'), accessor: (r) => r.code },
      { header: t('accounting.name'), accessor: (r) => r.name },
      { header: t('accounting.type'), accessor: (r) => t(`accounting.types.${r.type}`) },
      { header: t('accounting.debit'), accessor: (r) => dec(r.debit).toFixed(2) },
      { header: t('accounting.credit'), accessor: (r) => dec(r.credit).toFixed(2) },
      { header: t('accounting.netBalance'), accessor: (r) => dec(r.balance).toFixed(2) },
    ],
    [t]
  )
  const ledgerReport = useMemo<ReportColumn<LedgerRow>[]>(
    () => [
      { header: t('accounting.date'), accessor: (r) => f.date(r.tsUtc) },
      { header: t('accounting.documentNumber'), accessor: (r) => r.documentNumber ?? '' },
      { header: t('accounting.description'), accessor: (r) => r.description },
      { header: t('accounting.debit'), accessor: (r) => dec(r.debit).toFixed(2) },
      { header: t('accounting.credit'), accessor: (r) => dec(r.credit).toFixed(2) },
      { header: t('accounting.runningBalance'), accessor: (r) => dec(r.running).toFixed(2) },
    ],
    [f, t]
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg border bg-card p-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex w-72 flex-col gap-1">
            <Label htmlFor="accounting-balance-account" className="text-xs">
              {t('accounting.account')}
            </Label>
            <Combobox
              id="accounting-balance-account"
              options={accountOptions}
              value={accountId}
              onChange={(v) => onAccountChange(v)}
              placeholder={t('accounting.allAccounts')}
              clearable
              testId="accounting-balance-account-select"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="accounting-balance-date" className="text-xs">
              {t('accounting.asOfDate')}
            </Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="accounting-balance-date"
                type="date"
                value={date}
                onChange={(e) => e.target.value && setDate(e.target.value)}
                className="h-9 w-40"
                data-testid="accounting-balance-date"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDate(toDateInputValue(new Date()))}
              >
                {t('accounting.today')}
              </Button>
            </div>
          </div>
        </div>
        {account ? (
          <ReportToolbar<LedgerRow>
            tableId={`accounting-ledger-${account.code}`}
            columns={ledgerReport}
            data={visibleLedger}
          />
        ) : (
          <ReportToolbar<TbRow>
            tableId="accounting-trial-balance"
            columns={tbReport}
            data={visibleTb}
          />
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      {account ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <SummaryCard label={t('accounting.accountInfo')}>
            <span className="block truncate text-base font-semibold">
              {account.code} · {account.name}
            </span>
            <span className="text-xs text-muted-foreground">
              {t('accounting.normalSide', {
                side: isDebitNormal(account.type) ? t('accounting.debit') : t('accounting.credit'),
              })}
            </span>
          </SummaryCard>
          <SummaryCard label={t('accounting.totalDebit')}>
            <MoneyCell value={ledgerTotals.debit} className="text-left text-lg font-semibold" />
          </SummaryCard>
          <SummaryCard label={t('accounting.totalCredit')}>
            <MoneyCell value={ledgerTotals.credit} className="text-left text-lg font-semibold" />
          </SummaryCard>
          <SummaryCard label={t('accounting.balanceAsOf', { asOf: f.date(asOf) })}>
            <span
              data-testid="accounting-balance-value"
              className="block text-lg font-bold tabular-nums"
            >
              {f.money(balance ?? ledgerRows[ledgerRows.length - 1]?.running ?? '0')}
            </span>
          </SummaryCard>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <SummaryCard label={t('accounting.totalAssets')}>
            <MoneyCell value={summary.assets} className="text-left text-lg font-semibold" />
          </SummaryCard>
          <SummaryCard label={t('accounting.totalLiabilitiesEquity')}>
            <MoneyCell value={summary.liabEq} className="text-left text-lg font-semibold" />
          </SummaryCard>
          <SummaryCard label={t('accounting.totalDebit')}>
            <MoneyCell value={summary.totalDebit} className="text-left text-lg font-semibold" />
          </SummaryCard>
          <SummaryCard
            label={t('accounting.totalCredit')}
            badge={
              summary.balanced ? (
                <Badge variant="success" dot>
                  {t('accounting.balanced')}
                </Badge>
              ) : (
                <Badge variant="destructive">
                  {t('accounting.differenceAmount', { amount: f.money(summary.diff) })}
                </Badge>
              )
            }
          >
            <MoneyCell value={summary.totalCredit} className="text-left text-lg font-semibold" />
          </SummaryCard>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {account ? (
          <DataTable<LedgerRow>
            columns={ledgerColumns}
            data={ledgerRows}
            onVisibleRowsChange={setVisibleLedger}
            ariaLabel={t('accounting.generalLedger')}
            emptyState={t('accounting.emptyLedger')}
            filterPlaceholder={t('accounting.filterLedger')}
          />
        ) : (
          <DataTable<TbRow>
            columns={tbColumns}
            data={tbRows}
            loading={trial === null && error === null}
            onVisibleRowsChange={setVisibleTb}
            onRowClick={(r) => onAccountChange(r.id)}
            ariaLabel={t('accounting.trialBalance')}
            emptyState={t('accounting.empty')}
            filterPlaceholder={t('accounting.filterTrialBalance')}
          />
        )}
      </div>
    </div>
  )
}

function SummaryCard({
  label,
  badge,
  children,
}: {
  label: string
  badge?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="min-w-0 rounded-lg border bg-card p-3">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
        <span className="truncate">{label}</span>
        {badge}
      </div>
      <div className="mt-1.5 min-w-0">{children}</div>
    </div>
  )
}
