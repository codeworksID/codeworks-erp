/**
 * ChartOfAccountsTab — accounts with their CURRENT balance (normal
 * direction, IDR base, from `accounting:getTrialBalance`), type chips
 * with counts, search, export of the visible rows. Row click opens the
 * account's ledger; the pencil edits the account.
 */
import { DataTable } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { MoneyCell } from '@renderer/pages/shared/Field'
import type { Account, AccountType, TrialBalanceRow } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import { BookOpen, Pencil, Plus } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { ACCOUNT_TYPES } from './AccountDialog'

/** Debit-normal account types (assets, expenses). */
export function isDebitNormal(type: AccountType): boolean {
  return type === 'asset' || type === 'expense'
}

function dec(v: string | null | undefined): Decimal {
  try {
    return new Decimal(v && v.trim() !== '' ? v : '0')
  } catch {
    return new Decimal(0)
  }
}

/** Balance in the account's normal direction (positive = normal). */
export function normalBalance(type: AccountType, debit: string, credit: string): Decimal {
  return isDebitNormal(type) ? dec(debit).minus(dec(credit)) : dec(credit).minus(dec(debit))
}

interface AccountRow extends Record<string, unknown> {
  id: string
  code: string
  name: string
  type: AccountType
  parentLabel: string
  balance: string
  isActive: boolean
  raw: Account
}

export interface ChartOfAccountsTabProps {
  accounts: readonly Account[]
  trialRows: readonly TrialBalanceRow[]
  /** Day the balances are for; null while they load. */
  asOf: number | null
  loading: boolean
  onNew: () => void
  onEdit: (account: Account) => void
  onLedger: (accountId: string) => void
}

export function ChartOfAccountsTab({
  accounts,
  trialRows,
  asOf,
  loading,
  onNew,
  onEdit,
  onLedger,
}: ChartOfAccountsTabProps) {
  const t = useT()
  const f = useFormatters()
  const [types, setTypes] = useState<string[]>([])
  const [visible, setVisible] = useState<AccountRow[]>([])

  const rows = useMemo<AccountRow[]>(() => {
    const byId = new Map(accounts.map((a) => [a.id, a]))
    const tb = new Map(trialRows.map((r) => [r.accountId, r]))
    return accounts
      .slice()
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((a) => {
        const r = tb.get(a.id)
        const parent = a.parentId ? byId.get(a.parentId) : undefined
        return {
          id: a.id,
          code: a.code,
          name: a.name,
          type: a.type,
          parentLabel: parent ? `${parent.code} · ${parent.name}` : '',
          balance: r ? normalBalance(a.type, r.debit, r.credit).toFixed() : '0',
          isActive: a.isActive,
          raw: a,
        }
      })
  }, [accounts, trialRows])

  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const r of rows) c[r.type] = (c[r.type] ?? 0) + 1
    return c
  }, [rows])

  const filterFn = useCallback(
    (r: AccountRow) => types.length === 0 || types.includes(r.type),
    [types]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<AccountRow & RowData>()
    return [
      helper.accessor('code', {
        header: t('accounting.code'),
        size: 90,
        cell: (info) => <span className="font-mono text-xs font-medium">{info.getValue()}</span>,
      }),
      helper.accessor('name', {
        header: t('accounting.name'),
        cell: (info) => {
          const r = info.row.original as AccountRow
          return (
            <div className="flex min-w-0 flex-col">
              <span className={cn('truncate font-medium', !r.isActive && 'text-muted-foreground')}>
                {info.getValue()}
              </span>
              {r.parentLabel && (
                <span className="truncate text-[0.6875rem] text-muted-foreground">
                  {t('accounting.parentOf', { parent: r.parentLabel })}
                </span>
              )}
            </div>
          )
        },
      }),
      helper.accessor('type', {
        header: t('accounting.type'),
        size: 120,
        cell: (info) => <Badge variant="outline">{t(`accounting.types.${info.getValue()}`)}</Badge>,
      }),
      helper.accessor('balance', {
        header: t('accounting.currentBalance'),
        size: 160,
        meta: { numeric: true },
        sortFn: (a, b) => dec(a.original.balance).comparedTo(dec(b.original.balance)),
        cell: (info) => (
          <MoneyCell
            value={info.getValue()}
            className={cn(
              dec(info.getValue()).isNegative() && 'text-amber-700 dark:text-amber-400'
            )}
          />
        ),
      }),
      helper.accessor('isActive', {
        header: t('accounting.status'),
        size: 100,
        cell: (info) =>
          info.getValue() ? (
            <Badge variant="success" dot>
              {t('accounting.statusActive')}
            </Badge>
          ) : (
            <Badge variant="secondary" dot>
              {t('accounting.statusInactive')}
            </Badge>
          ),
      }),
      helper.display({
        id: 'actions',
        header: () => <span className="sr-only">{t('accounting.actions')}</span>,
        size: 80,
        cell: (info) => {
          const row = info.row.original as AccountRow
          return (
            <div
              role="toolbar"
              className="flex items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-primary"
                title={t('accounting.viewLedger')}
                aria-label={t('accounting.viewLedger')}
                data-testid={`accounting-ledger-${row.id}`}
                onClick={() => onLedger(row.id)}
              >
                <BookOpen className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-primary"
                title={t('common.edit')}
                aria-label={t('common.edit')}
                data-testid={`accounting-edit-${row.id}`}
                onClick={() => onEdit(row.raw)}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [onEdit, onLedger, t])

  const reportColumns = useMemo<ReportColumn<AccountRow>[]>(
    () => [
      { header: t('accounting.code'), accessor: (r) => r.code },
      { header: t('accounting.name'), accessor: (r) => r.name },
      { header: t('accounting.type'), accessor: (r) => t(`accounting.types.${r.type}`) },
      { header: t('accounting.parent'), accessor: (r) => r.parentLabel },
      { header: t('accounting.currentBalanceIdr'), accessor: (r) => dec(r.balance).toFixed(2) },
      {
        header: t('accounting.status'),
        accessor: (r) =>
          r.isActive ? t('accounting.statusActive') : t('accounting.statusInactive'),
      },
    ],
    [t]
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FilterChips
          options={ACCOUNT_TYPES.map((ty) => ({
            value: ty,
            label: t(`accounting.types.${ty}`),
            count: counts[ty] ?? 0,
          }))}
          value={types}
          onChange={setTypes}
          testId="accounting-type-chips"
        />
        <div className="flex items-center gap-2">
          {asOf !== null && (
            <span className="text-sm text-muted-foreground" data-testid="accounting-chart-as-of">
              {t('accounting.balanceAsOf', { asOf: f.date(asOf) })}
            </span>
          )}
          <ReportToolbar<AccountRow>
            tableId="accounting-chart"
            columns={reportColumns}
            data={visible}
          />
          <Button
            type="button"
            onClick={onNew}
            data-testid="accounting-new-account-button"
            className="gap-1.5"
          >
            <Plus className="h-4 w-4" />
            <span>{t('accounting.newAccount')}</span>
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<AccountRow>
          columns={columns}
          data={rows}
          loading={loading}
          filterFn={filterFn}
          onVisibleRowsChange={setVisible}
          onRowClick={(r) => onLedger(r.id)}
          ariaLabel={t('accounting.tab.chart')}
          emptyState={t('accounting.empty')}
          emptyAction={{ label: t('accounting.newAccount'), onClick: onNew }}
          filterPlaceholder={t('accounting.filterAccounts')}
        />
      </div>
    </div>
  )
}
