/**
 * AccountingPage — Bagan Akun (with current balances) · Jurnal Umum ·
 * Neraca Saldo / Buku Besar.
 *
 * The page loads accounts, the newest journal entries (older ones on request
 * or when a date range needs them, and it says so) and the current trial
 * balance; each tab is its own component:
 *   - ChartOfAccountsTab: accounts + balance, type chips, edit / ledger.
 *   - JournalTab: formatted journal list with source-document links.
 *   - BalancesTab: trial balance as of a date or one account's ledger.
 * Forms: AccountDialog (create / edit / deactivate) and JournalEntryForm
 * (account Combobox, MoneyInput, live balance indicator).
 *
 * Route params (quick actions): `{ tab: 'chart' | 'journal' | 'balances',
 * action: 'new' }` — `action: 'new'` opens the journal form (or the
 * account form on the chart tab).
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Tabs, TabsBadge, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { accountName } from '@renderer/i18n/active'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { SELECTED_ID_TESTID } from '@renderer/pages/shared/Field'
import { useRouteParams } from '@renderer/router'
import type { Account, AccountingGetTrialBalanceResponse, JournalEntry } from '@shared/ipc'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AccountDialog } from './AccountDialog'
import { BalancesTab } from './BalancesTab'
import { BudgetTab } from './BudgetTab'
import { CashAccountsTab } from './CashAccountsTab'
import { ChartOfAccountsTab } from './ChartOfAccountsTab'
import { JournalEntryForm } from './JournalEntryForm'
import { JournalTab } from './JournalTab'
import { PeriodLockControl } from './PeriodLockControl'

const JOURNAL_PAGE_SIZE = 500
/** What the page opens with; a year of a busy company takes minutes to load. */
const JOURNAL_FIRST_LOAD = 1000

type TabId = 'chart' | 'journal' | 'balances' | 'cash' | 'budget'
const TABS: readonly TabId[] = ['chart', 'journal', 'balances', 'cash', 'budget']

export function AccountingPage() {
  // Period locking is admin-only (main enforces it on accounting:closePeriod too).
  const isAdmin = useOptionalAuth()?.user?.role === 'admin'
  const t = useT()
  const params = useRouteParams('accounting')
  const initialTab: TabId = TABS.includes(params.tab as TabId) ? (params.tab as TabId) : 'chart'

  const [tab, setTab] = useState<TabId>(initialTab)
  const [rawAccounts, setAccounts] = useState<Account[]>([])
  const [entries, setEntries] = useState<JournalEntry[]>([])
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const loaded = useRef<{ entries: JournalEntry[]; run: number }>({ entries: [], run: 0 })
  const [rawTrial, setTrial] = useState<AccountingGetTrialBalanceResponse | null>(null)
  // Seeded accounts show in the UI language; renamed ones as typed.
  const { locale } = useLocale()
  const accounts = useMemo(
    () => rawAccounts.map((a) => ({ ...a, name: accountName(a.code, a.name, locale) })),
    [rawAccounts, locale]
  )
  const trial = useMemo(
    () =>
      rawTrial && {
        ...rawTrial,
        rows: rawTrial.rows.map((r) => ({
          ...r,
          name: accountName(r.code, r.name, locale),
        })),
      },
    [rawTrial, locale]
  )
  const [dataVersion, setDataVersion] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [accountDialog, setAccountDialog] = useState<{ open: boolean; account: Account | null }>({
    open: params.action === 'new' && initialTab === 'chart',
    account: null,
  })
  const [journalForm, setJournalForm] = useState<{ open: boolean; editing: JournalEntry | null }>({
    open: params.action === 'new' && initialTab === 'journal',
    editing: null,
  })
  const [ledgerAccountId, setLedgerAccountId] = useState('')
  const [selectedAccountId, setSelectedAccountId] = useState<string>('')

  /** Go on from `start`, newest first, until `enough` or the very first entry. */
  const loadEntries = useCallback(
    async (start: JournalEntry[], enough: (all: JournalEntry[]) => boolean) => {
      const run = ++loaded.current.run
      const all = start.slice()
      const known = new Set(all.map((e) => e.id))
      let offset = start.length
      let older = true
      while (older && !(offset > start.length && enough(all))) {
        const { entries: page } = await window.api.listJournalEntries({
          limit: JOURNAL_PAGE_SIZE,
          offset,
        })
        // A newer load, or leaving the page, ends this one.
        if (loaded.current.run !== run) return
        // Something posted meanwhile moves the pages along by one.
        for (const e of page) if (!known.has(e.id)) all.push(e)
        for (const e of page) known.add(e.id)
        offset += page.length
        older = page.length === JOURNAL_PAGE_SIZE
      }
      loaded.current.entries = all
      setEntries(all)
      setHasOlder(older)
    },
    []
  )
  useEffect(
    () => () => {
      loaded.current.run++
    },
    []
  )

  /** Load older entries: all, or those of the days since `fromTs`. */
  const loadOlder = useCallback(
    async (fromTs: number | null) => {
      setLoadingOlder(true)
      try {
        await loadEntries(
          loaded.current.entries,
          (all) => fromTs !== null && (all.at(-1)?.tsUtc ?? 0) < fromTs
        )
      } catch (err) {
        setError(plainError(err))
      } finally {
        setLoadingOlder(false)
      }
    },
    [loadEntries]
  )

  const refreshAll = useCallback(async () => {
    setError(null)
    try {
      // A reload keeps the entries that were asked for on screen.
      const wanted = Math.max(JOURNAL_FIRST_LOAD, loaded.current.entries.length)
      const [accList, , tb] = await Promise.all([
        window.api.listAccounts({}),
        loadEntries([], (all) => all.length >= wanted),
        window.api.getTrialBalance({ asOf: Math.floor(Date.now() / 1000) }),
      ])
      setAccounts(accList.accounts)
      setTrial(tb)
      setDataVersion((v) => v + 1)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setLoading(false)
    }
  }, [loadEntries])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  const openLedger = useCallback((accountId: string) => {
    setLedgerAccountId(accountId)
    setTab('balances')
  }, [])

  const accountCount = accounts.length
  const entryCount = entries.length

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{t('accounting.title')}</h1>
          <p className="text-sm text-muted-foreground" data-testid="accounting-subtitle">
            {t(hasOlder ? 'accounting.summaryNewest' : 'accounting.summary', {
              accounts: accountCount,
              entries: entryCount,
            })}
          </p>
        </div>
        {isAdmin && <PeriodLockControl />}
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as TabId)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList>
          <TabsTrigger value="chart" data-testid="accounting-tab-chart">
            <span>{t('accounting.tab.chart')}</span>
            {accountCount > 0 && <TabsBadge>{accountCount}</TabsBadge>}
          </TabsTrigger>
          <TabsTrigger value="journal" data-testid="accounting-tab-journal">
            <span>{t('accounting.tab.journal')}</span>
            {entryCount > 0 && <TabsBadge>{hasOlder ? `${entryCount}+` : entryCount}</TabsBadge>}
          </TabsTrigger>
          <TabsTrigger value="balances" data-testid="accounting-tab-balances">
            <span>{t('accounting.tab.balances')}</span>
          </TabsTrigger>
          <TabsTrigger value="cash" data-testid="accounting-tab-cash">
            <span>{t('accounting.tab.cash')}</span>
          </TabsTrigger>
          <TabsTrigger value="budget" data-testid="accounting-tab-budget">
            <span>{t('accounting.tab.budget')}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="cash" className="mt-3 flex min-h-0 flex-1 flex-col">
          <CashAccountsTab />
        </TabsContent>

        <TabsContent value="chart" className="mt-3 flex min-h-0 flex-1 flex-col">
          <ChartOfAccountsTab
            accounts={accounts}
            trialRows={trial?.rows ?? []}
            asOf={trial?.asOf ?? null}
            loading={loading}
            onNew={() => {
              setSelectedAccountId('')
              setAccountDialog({ open: true, account: null })
            }}
            onEdit={(account) => {
              setSelectedAccountId(account.id)
              setAccountDialog({ open: true, account })
            }}
            onLedger={openLedger}
          />
        </TabsContent>

        <TabsContent value="journal" className="mt-3 flex min-h-0 flex-1 flex-col">
          <JournalTab
            entries={entries}
            accounts={accounts}
            loading={loading}
            hasOlder={hasOlder}
            loadingOlder={loadingOlder}
            onLoadOlder={loadOlder}
            onNew={() => setJournalForm({ open: true, editing: null })}
            onEdit={(entry) => setJournalForm({ open: true, editing: entry })}
          />
        </TabsContent>

        <TabsContent value="balances" className="mt-3 flex min-h-0 flex-1 flex-col">
          <BalancesTab
            accounts={accounts}
            entries={entries}
            accountId={ledgerAccountId}
            onAccountChange={setLedgerAccountId}
            dataVersion={dataVersion}
          />
        </TabsContent>
        <TabsContent value="budget" className="mt-3 flex min-h-0 flex-1 flex-col">
          <BudgetTab />
        </TabsContent>
      </Tabs>

      <AccountDialog
        open={accountDialog.open}
        onOpenChange={(open) => setAccountDialog((s) => ({ ...s, open }))}
        accounts={accounts}
        account={accountDialog.account}
        onSaved={async (account) => {
          if (account) setSelectedAccountId(account.id)
          await refreshAll()
        }}
      />
      <JournalEntryForm
        open={journalForm.open}
        onOpenChange={(open) => setJournalForm((s) => ({ ...s, open }))}
        accounts={accounts}
        editing={journalForm.editing}
        onSaved={refreshAll}
      />

      <span hidden data-testid={SELECTED_ID_TESTID}>
        {selectedAccountId}
      </span>
    </div>
  )
}
