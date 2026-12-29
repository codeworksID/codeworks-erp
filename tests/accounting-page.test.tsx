/**
 * AccountingPage tests (plan todo 22 surface).
 *
 * jsdom-rendered tests for the renderer page covering the brief:
 *   (a) create account → calls accounting:createAccount + refreshes
 *   (b) post a balanced journal entry → succeeds with no error
 *   (c) post an unbalanced entry → surfaces the localized error
 *   (d) deactivating an account calls accounting:deactivateAccount
 *
 * `window.api` is MUTATED onto `window` (never reassigned — see
 * learnings.md T17 gotcha 3).
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { AccountingPage } from '../src/renderer/pages/accounting/AccountingPage'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

interface FakeApiOverrides {
  listAccounts?: ReturnType<typeof vi.fn>
  listJournalEntries?: ReturnType<typeof vi.fn>
  createAccount?: ReturnType<typeof vi.fn>
  updateAccount?: ReturnType<typeof vi.fn>
  deactivateAccount?: ReturnType<typeof vi.fn>
  postJournalEntry?: ReturnType<typeof vi.fn>
  updateJournalEntry?: ReturnType<typeof vi.fn>
  getJournalEntry?: ReturnType<typeof vi.fn>
  getAccountBalance?: ReturnType<typeof vi.fn>
  getTrialBalance?: ReturnType<typeof vi.fn>
}

const ACCOUNTS = [
  {
    id: 'acc-cash',
    code: '1000',
    name: 'Cash',
    type: 'asset' as const,
    parentId: null,
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'acc-rev',
    code: '4000',
    name: 'Revenue',
    type: 'revenue' as const,
    parentId: null,
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  },
]

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  return {
    listAccounts:
      overrides.listAccounts ?? vi.fn(async () => ({ ok: true as const, accounts: ACCOUNTS })),
    listJournalEntries:
      overrides.listJournalEntries ?? vi.fn(async () => ({ ok: true as const, entries: [] })),
    createAccount:
      overrides.createAccount ??
      vi.fn(async () => ({
        ok: true as const,
        account: {
          id: 'acc-new',
          code: '5000',
          name: 'Expense',
          type: 'expense' as const,
          parentId: null,
          isActive: true,
          createdAt: 1,
          updatedAt: 1,
        },
      })),
    updateAccount:
      overrides.updateAccount ?? vi.fn(async () => ({ ok: true as const, account: {} })),
    deactivateAccount: overrides.deactivateAccount ?? vi.fn(async () => ({ ok: true as const })),
    postJournalEntry:
      overrides.postJournalEntry ??
      vi.fn(async () => ({
        ok: true as const,
        entry: {
          id: 'je-1',
          tsUtc: 1,
          memo: 'Test',
          refType: null,
          refId: null,
          postedByUserId: null,
          createdAt: 1,
          lines: [],
        },
      })),
    updateJournalEntry:
      overrides.updateJournalEntry ??
      vi.fn(async () => ({
        ok: true as const,
        entry: {
          id: 'je-1',
          tsUtc: 1,
          memo: 'Updated Test',
          refType: null,
          refId: null,
          postedByUserId: null,
          createdAt: 1,
          lines: [],
        },
      })),
    getJournalEntry:
      overrides.getJournalEntry ?? vi.fn(async () => ({ ok: true as const, entry: null })),
    getAccountBalance:
      overrides.getAccountBalance ??
      vi.fn(async () => ({ ok: true as const, balance: '100.0000' })),
    getTrialBalance:
      overrides.getTrialBalance ??
      vi.fn(async () => ({
        ok: true as const,
        asOf: 1,
        baseCurrency: 'IDR',
        rows: ACCOUNTS.map((a) => ({
          accountId: a.id,
          code: a.code,
          name: a.name,
          type: a.type,
          isActive: true,
          debit: '0.0000',
          credit: '0.0000',
          balance: '0.0000',
        })),
        totalDebit: '0.0000',
        totalCredit: '0.0000',
        isBalanced: true,
      })),
  } as unknown as ErpApi
}

function mount(opts: { api?: ErpApi; locale?: 'id' | 'en' } = {}) {
  const w = window as Window & { api?: ErpApi }
  w.api = opts.api ?? buildFakeApi()
  window.localStorage.clear()
  window.confirm = vi.fn(() => true)
  return render(
    <LocaleProvider {...(opts.locale !== undefined ? { initialLocale: opts.locale } : {})}>
      <ToastRoot>
        <AccountingPage />
      </ToastRoot>
    </LocaleProvider>
  )
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function pickAccount(idx: number, accountId: string) {
  await userEvent.click(screen.getByTestId(`accounting-journal-account-${idx}`))
  await userEvent.click(
    await screen.findByTestId(`accounting-journal-account-${idx}-option-${accountId}`)
  )
}

function line(id: string, entryId: string, accountId: string, debit: string, credit: string) {
  return {
    id,
    journalEntryId: entryId,
    accountId,
    debit,
    credit,
    currencyCode: 'IDR',
    fxRateLocked: '1',
    createdAt: 1,
  }
}

describe('AccountingPage — chart of accounts (todo 22)', () => {
  it('create account happy path', async () => {
    const api = buildFakeApi()
    mount({ api, locale: 'en' })

    await screen.findByTestId('accounting-tab-chart')
    await userEvent.click(await screen.findByTestId('accounting-new-account-button'))
    await userEvent.type(screen.getByTestId('accounting-code-input'), '5000')
    await userEvent.type(screen.getByTestId('accounting-name-input'), 'Expense')
    await userEvent.click(screen.getByTestId('accounting-create'))

    await waitFor(() => {
      expect(api.createAccount).toHaveBeenCalled()
    })
    expect(api.createAccount).toHaveBeenCalledWith(
      expect.objectContaining({ code: '5000', name: 'Expense' })
    )
  })

  it('edit button populates the form and saves via updateAccount (code locked)', async () => {
    const api = buildFakeApi({
      updateAccount: vi.fn(async () => ({ ok: true as const, account: ACCOUNTS[0] })),
    })
    mount({ api, locale: 'en' })

    await screen.findByTestId('accounting-tab-chart')
    await userEvent.click(await screen.findByTestId('accounting-edit-acc-cash'))

    await waitFor(() => {
      expect(screen.getByTestId('accounting-code-input')).toHaveValue('1000')
    })
    expect(screen.getByTestId('accounting-code-input')).toBeDisabled()
    await userEvent.clear(screen.getByTestId('accounting-name-input'))
    await userEvent.type(screen.getByTestId('accounting-name-input'), 'Kas Kecil')
    await userEvent.click(screen.getByTestId('accounting-create'))
    await waitFor(() =>
      expect(api.updateAccount).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'acc-cash', name: 'Kas Kecil' })
      )
    )
    expect(api.createAccount).not.toHaveBeenCalled()
  })

  it('deactivate asks for confirmation then calls accounting:deactivateAccount', async () => {
    const api = buildFakeApi()
    mount({ api, locale: 'en' })
    await userEvent.click(await screen.findByTestId('accounting-edit-acc-cash'))
    await userEvent.click(screen.getByTestId('accounting-deactivate'))
    expect(api.deactivateAccount).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByTestId('accounting-deactivate-confirm-confirm'))
    await waitFor(() => expect(api.deactivateAccount).toHaveBeenCalledWith({ id: 'acc-cash' }))
  })

  it('shows each account with its formatted current balance (normal direction)', async () => {
    const api = buildFakeApi({
      getTrialBalance: vi.fn(async () => ({
        ok: true as const,
        asOf: 1,
        baseCurrency: 'IDR',
        rows: [
          {
            accountId: 'acc-cash',
            code: '1000',
            name: 'Cash',
            type: 'asset',
            isActive: true,
            debit: '1500000.0000',
            credit: '0.0000',
            balance: '1500000.0000',
          },
          {
            accountId: 'acc-rev',
            code: '4000',
            name: 'Revenue',
            type: 'revenue',
            isActive: true,
            debit: '0.0000',
            credit: '1500000.0000',
            balance: '-1500000.0000',
          },
        ],
        totalDebit: '1500000.0000',
        totalCredit: '1500000.0000',
        isBalanced: true,
      })),
    })
    mount({ api, locale: 'en' })
    await waitFor(() => expect(screen.getAllByText('Rp 1,500,000')).toHaveLength(2))
    expect(screen.queryByText(/1500000\.0000/)).toBeNull()
  })
})

describe('AccountingPage — journal entry (todo 22)', () => {
  it('balanced entry posts successfully with a live balance indicator', async () => {
    const api = buildFakeApi()
    mount({ api, locale: 'en' })

    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    await userEvent.click(await screen.findByTestId('accounting-new-entry-button'))

    await userEvent.type(screen.getByTestId('accounting-journal-memo'), 'Test entry')

    await pickAccount(0, 'acc-cash')
    await userEvent.type(screen.getByTestId('accounting-journal-debit-0'), '100')
    expect(screen.getByTestId('accounting-journal-balance')).toHaveTextContent(
      'Out of balance by Rp 100'
    )
    expect(screen.getByTestId('accounting-journal-post')).toBeDisabled()

    await pickAccount(1, 'acc-rev')
    await userEvent.type(screen.getByTestId('accounting-journal-credit-1'), '100')
    expect(screen.getByTestId('accounting-journal-balance')).toHaveTextContent('Balanced')

    await userEvent.click(screen.getByTestId('accounting-journal-post'))

    await waitFor(() => {
      expect(api.postJournalEntry).toHaveBeenCalled()
    })
    const call = (api.postJournalEntry as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      memo: string
      lines: Array<{ accountId: string; debit: string; credit: string; currencyCode: string }>
    }
    expect(call.memo).toBe('Test entry')
    expect(call.lines).toEqual([
      { accountId: 'acc-cash', debit: '100', credit: '0', currencyCode: 'IDR' },
      { accountId: 'acc-rev', debit: '0', credit: '100', currencyCode: 'IDR' },
    ])
  })

  it('an unbalanced draft cannot be saved and explains why', async () => {
    const api = buildFakeApi()
    mount({ api, locale: 'en' })
    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    await userEvent.click(await screen.findByTestId('accounting-new-entry-button'))
    await userEvent.type(screen.getByTestId('accounting-journal-memo'), 'Unbalanced entry')
    await pickAccount(0, 'acc-cash')
    await userEvent.type(screen.getByTestId('accounting-journal-debit-0'), '100')
    await pickAccount(1, 'acc-rev')
    await userEvent.type(screen.getByTestId('accounting-journal-credit-1'), '50')

    expect(screen.getByTestId('accounting-journal-post')).toBeDisabled()
    expect(screen.getByTestId('accounting-journal-problem')).toHaveTextContent(
      'Total debit must equal total credit.'
    )
    expect(screen.getByTestId('accounting-journal-balance')).toHaveTextContent('Rp 50')
    expect(api.postJournalEntry).not.toHaveBeenCalled()
  })

  it('a server-side ACCOUNTING_UNBALANCED_JOURNAL rejection surfaces the i18n message', async () => {
    const api = buildFakeApi({
      postJournalEntry: vi.fn(async () => ({
        ok: false as const,
        code: 'ACCOUNTING_UNBALANCED_JOURNAL' as const,
        message: 'unbalanced',
      })),
    })
    mount({ api, locale: 'en' })

    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    await userEvent.click(await screen.findByTestId('accounting-new-entry-button'))
    await userEvent.type(screen.getByTestId('accounting-journal-memo'), 'Entry')
    await pickAccount(0, 'acc-cash')
    await userEvent.type(screen.getByTestId('accounting-journal-debit-0'), '100')
    await pickAccount(1, 'acc-rev')
    await userEvent.type(screen.getByTestId('accounting-journal-credit-1'), '100')
    await userEvent.click(screen.getByTestId('accounting-journal-post'))

    await waitFor(() => {
      expect(api.postJournalEntry).toHaveBeenCalled()
    })
    expect(await screen.findByTestId('accounting-journal-error')).toHaveTextContent(
      /Σdebit must equal Σcredit per currency/
    )
  })

  it('adding a line pre-fills the balancing amount', async () => {
    mount({ locale: 'en' })
    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    await userEvent.click(await screen.findByTestId('accounting-new-entry-button'))
    await userEvent.type(screen.getByTestId('accounting-journal-debit-0'), '250')
    await userEvent.click(screen.getByTestId('accounting-journal-add-line'))
    expect(screen.getByTestId('accounting-journal-credit-2')).toHaveValue('250')
  })

  it('editing an existing manual journal entry calls updateJournalEntry', async () => {
    const existingEntry = {
      id: 'je-existing',
      tsUtc: 1700000000,
      memo: 'Original Memo',
      refType: null,
      refId: null,
      postedByUserId: null,
      createdAt: 1700000000,
      lines: [
        line('l-1', 'je-existing', 'acc-cash', '100', '0'),
        line('l-2', 'je-existing', 'acc-rev', '0', '100'),
      ],
    }
    const api = buildFakeApi({
      listJournalEntries: vi.fn(async () => ({ ok: true as const, entries: [existingEntry] })),
    })
    mount({ api, locale: 'en' })

    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    await userEvent.click(await screen.findByTestId('accounting-journal-edit-je-existing'))

    expect(screen.getByTestId('accounting-journal-memo')).toHaveValue('Original Memo')

    await userEvent.clear(screen.getByTestId('accounting-journal-memo'))
    await userEvent.type(screen.getByTestId('accounting-journal-memo'), 'Modified Memo')

    await userEvent.click(screen.getByTestId('accounting-journal-post'))

    await waitFor(() => {
      expect(api.updateJournalEntry).toHaveBeenCalled()
    })
    const call = (api.updateJournalEntry as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      id: string
      memo: string
      tsUtc: number
      lines: Array<{ accountId: string; debit: string; credit: string; currencyCode: string }>
    }
    expect(call.id).toBe('je-existing')
    expect(call.memo).toBe('Modified Memo')
    // Date unchanged → the original timestamp is kept.
    expect(call.tsUtc).toBe(1700000000)
    expect(call.lines).toHaveLength(2)
  })

  it('system entries show a readable source document and are not editable', async () => {
    const systemEntry = {
      id: 'je-sys',
      tsUtc: 1700000000,
      memo: 'Sales invoice INV-007/2026',
      refType: 'sales_invoice',
      refId: 'inv-7',
      linkType: 'sales_invoice',
      linkId: 'inv-7',
      documentNumber: 'INV-007/2026',
      postedByUserId: null,
      createdAt: 1700000000,
      lines: [
        line('s-1', 'je-sys', 'acc-cash', '1500000.0000', '0.0000'),
        line('s-2', 'je-sys', 'acc-rev', '0.0000', '1500000.0000'),
      ],
    }
    const api = buildFakeApi({
      listJournalEntries: vi.fn(async () => ({ ok: true as const, entries: [systemEntry] })),
    })
    mount({ api, locale: 'id' })
    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    const row = await screen.findByTestId('data-table-row-0')
    expect(row).toHaveTextContent('INV-007/2026')
    expect(row).toHaveTextContent('Faktur Penjualan')
    expect(row).toHaveTextContent('Rp 1.500.000')
    expect(row).not.toHaveTextContent('1500000.0000')
    expect(screen.queryByTestId('accounting-journal-edit-je-sys')).toBeNull()

    await userEvent.click(screen.getByTestId('accounting-journal-view-je-sys'))
    const detail = await screen.findByTestId('accounting-journal-detail')
    expect(detail).toHaveTextContent('Cash')
    expect(screen.queryByTestId('accounting-journal-detail-edit')).toBeNull()
  })

  it('the source link opens the document detail route', async () => {
    const systemEntry = {
      id: 'je-sys',
      tsUtc: 1700000000,
      memo: 'Sales invoice INV-007/2026',
      refType: 'sales_invoice',
      refId: 'inv-7',
      linkType: 'sales_invoice',
      linkId: 'inv-7',
      documentNumber: 'INV-007/2026',
      postedByUserId: null,
      createdAt: 1700000000,
      lines: [
        line('s-1', 'je-sys', 'acc-cash', '10', '0'),
        line('s-2', 'je-sys', 'acc-rev', '0', '10'),
      ],
    }
    const w = window as Window & { api?: ErpApi }
    w.api = buildFakeApi({
      listJournalEntries: vi.fn(async () => ({ ok: true as const, entries: [systemEntry] })),
    })
    function Probe() {
      const { route, params } = useRoute()
      return <span data-testid="probe">{`${route}:${params.id ?? ''}`}</span>
    }
    render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <RouteProvider initialRoute="accounting">
            <AccountingPage />
            <Probe />
          </RouteProvider>
        </ToastRoot>
      </LocaleProvider>
    )
    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    await userEvent.click(await screen.findByTestId('journal-ref-link-inv-7'))
    expect(screen.getByTestId('probe')).toHaveTextContent('invoiceDetail:inv-7')
  })

  it('a payment row navigates to its settled invoice without `search:global`', async () => {
    // Payment id != invoice id; resolver rewrites it.
    const paymentEntry = {
      id: 'je-pay',
      tsUtc: 1700000000,
      memo: 'Payment for invoice INV-008/2026',
      refType: 'payment_received',
      refId: 'pay-8',
      linkType: 'sales_invoice',
      linkId: 'inv-8',
      documentNumber: 'INV-008/2026',
      postedByUserId: null,
      createdAt: 1700000000,
      lines: [
        line('p-1', 'je-pay', 'acc-cash', '500', '0'),
        line('p-2', 'je-pay', 'acc-rev', '0', '500'),
      ],
    }
    const globalSearch = vi.fn(async () => ({
      ok: true as const,
      query: 'INV-008/2026',
      groups: [],
    }))
    const w = window as Window & { api?: ErpApi }
    w.api = buildFakeApi({
      listJournalEntries: vi.fn(async () => ({ ok: true as const, entries: [paymentEntry] })),
    })
    ;(w.api as unknown as { globalSearch: typeof globalSearch }).globalSearch = globalSearch
    function Probe() {
      const { route, params } = useRoute()
      return <span data-testid="probe">{`${route}:${params.id ?? ''}`}</span>
    }
    render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <RouteProvider initialRoute="accounting">
            <AccountingPage />
            <Probe />
          </RouteProvider>
        </ToastRoot>
      </LocaleProvider>
    )
    await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
    // The button test-id is keyed by the resolved linkId, so a payment
    // whose doc is `inv-8` is reachable as `journal-ref-link-inv-8`.
    await userEvent.click(await screen.findByTestId('journal-ref-link-inv-8'))
    expect(screen.getByTestId('probe')).toHaveTextContent('invoiceDetail:inv-8')
    expect(globalSearch).not.toHaveBeenCalled()
  })
})

describe('AccountingPage — balances tab', () => {
  it('renders trial balance and switches to ledger view when account is selected', async () => {
    const api = buildFakeApi()
    mount({ api, locale: 'en' })

    await userEvent.click(await screen.findByTestId('accounting-tab-balances'))

    expect(await screen.findByText('Total Assets')).toBeInTheDocument()
    expect(screen.getByText('Total Liabilities & Equity')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('accounting-balance-account-select'))
    await userEvent.click(
      await screen.findByTestId('accounting-balance-account-select-option-acc-cash')
    )

    await waitFor(() => {
      expect(api.getAccountBalance).toHaveBeenCalled()
    })
    await waitFor(() =>
      expect(screen.getByTestId('accounting-balance-value')).toHaveTextContent('Rp 100')
    )
  })
})

describe('AccountingPage — route params', () => {
  it('{ action: "new", tab: "journal" } opens the journal form', async () => {
    const w = window as Window & { api?: ErpApi }
    w.api = buildFakeApi()
    render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <RouteProvider
            initialRoute="accounting"
            initialParams={{ action: 'new', tab: 'journal' }}
          >
            <AccountingPage />
          </RouteProvider>
        </ToastRoot>
      </LocaleProvider>
    )
    expect(await screen.findByTestId('accounting-journal-form')).toBeInTheDocument()
  })
})

describe('AccountingPage — trial balance comes from main', () => {
  it('calls accounting:getTrialBalance and pages journal entries past 500 (no silent cap)', async () => {
    const page = (n: number, offset: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `je-${offset + i}`,
        tsUtc: 1,
        memo: 'm',
        refType: null,
        refId: null,
        postedByUserId: null,
        createdAt: 1,
        lines: [],
      }))
    const listJournalEntries = vi.fn(async ({ offset }: { offset: number }) => ({
      ok: true as const,
      entries: offset === 0 ? page(500, 0) : page(3, 500),
    }))
    const api = buildFakeApi({ listJournalEntries })
    mount({ api })
    await waitFor(() => expect(listJournalEntries).toHaveBeenCalledTimes(2))
    expect(listJournalEntries).toHaveBeenLastCalledWith({ limit: 500, offset: 500 })
    await waitFor(() =>
      expect(
        (api as unknown as { getTrialBalance: ReturnType<typeof vi.fn> }).getTrialBalance
      ).toHaveBeenCalled()
    )
  })

  describe('a long journal', () => {
    const DAY = 86_400
    const NOW = Math.floor(new Date(2027, 5, 30, 12).getTime() / 1000)
    /** 2,600 entries, one a day, newest first. */
    const TOTAL = 2600
    const api = () => {
      const listJournalEntries = vi.fn(async ({ limit, offset }: Record<string, number>) => ({
        ok: true as const,
        entries: Array.from({ length: Math.min(limit ?? 0, TOTAL - (offset ?? 0)) }, (_, i) => ({
          id: `je-${(offset ?? 0) + i}`,
          tsUtc: NOW - ((offset ?? 0) + i) * DAY,
          memo: 'm',
          refType: null,
          refId: null,
          postedByUserId: null,
          createdAt: 1,
          lines: [],
        })),
      }))
      return { listJournalEntries, api: buildFakeApi({ listJournalEntries }) }
    }

    it('opens with the newest 1,000, says so, and loads the rest on request', async () => {
      const fake = api()
      mount({ api: fake.api, locale: 'en' })
      await userEvent.click(await screen.findByTestId('accounting-tab-journal'))
      expect(await screen.findByTestId('accounting-journal-older')).toHaveTextContent(
        /Only the newest 1,?000 entries are loaded/
      )
      expect(fake.listJournalEntries).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('accounting-subtitle')).toHaveTextContent('newest 1000')
      await userEvent.click(screen.getByTestId('accounting-journal-load-all'))
      await waitFor(() => expect(screen.queryByTestId('accounting-journal-older')).toBeNull())
      expect(fake.listJournalEntries).toHaveBeenCalledTimes(6)
      expect(screen.getByTestId('accounting-subtitle')).toHaveTextContent('2,600')
    })
  })
})
