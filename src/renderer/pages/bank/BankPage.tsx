/**
 * Bank reconciliation (module `bank`).
 *
 * Pick a cash / bank account, import its statement CSV (columns mapped
 * once per file, see `statementCsv.ts`), then work the two lists down:
 * auto-match pairs rows with ledger lines of the same amount and a
 * nearby date; pick one row on each side to match by hand; book a row
 * that has no ledger line yet (bank fee, interest) straight from the
 * statement. The summary shows what the bank balance should be.
 */

import { Button } from '@renderer/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@renderer/components/ui/card'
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
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import type { Account } from '@shared/ipc'
import type {
  BookLineInfo,
  CashAccountInfo,
  ReconciliationSummaryInfo,
  StatementLineInfo,
} from '@shared/ipc-modules/bank'
import { Link2, Link2Off, Upload } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  guessMapping,
  type ParsedStatement,
  parseStatementCsv,
  type StatementMapping,
  toStatementRows,
} from './statementCsv'

const NONE = '__none__'

export function BankPage() {
  const t = useT()
  const f = useFormatters()
  const { locale } = useLocale()
  const toast = useOptionalToast()?.toast
  const [accounts, setAccounts] = useState<CashAccountInfo[]>([])
  const [accountId, setAccountId] = useState('')
  const [statement, setStatement] = useState<StatementLineInfo[]>([])
  const [book, setBook] = useState<BookLineInfo[]>([])
  const [summary, setSummary] = useState<ReconciliationSummaryInfo | null>(null)
  const [pickedRow, setPickedRow] = useState<string | null>(null)
  const [pickedBook, setPickedBook] = useState<string | null>(null)
  const [showMatched, setShowMatched] = useState(false)
  const [csv, setCsv] = useState<{ parsed: ParsedStatement; mapping: StatementMapping } | null>(
    null
  )
  const [booking, setBooking] = useState<StatementLineInfo | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const fail = useCallback(
    (message: string) =>
      toast?.({ title: t('bank.failed'), description: message, variant: 'destructive' }),
    [t, toast]
  )

  useEffect(() => {
    void window.api.call('cashAccounts:list', {}).then((res) => {
      if (!res.ok) return
      setAccounts(res.accounts)
      setAccountId((cur) => cur || res.accounts.find((a) => a.kind === 'bank')?.accountId || '')
    })
  }, [])

  const load = useCallback(async () => {
    if (!accountId) return
    const [s, b, sum] = await Promise.all([
      window.api.call('bank:listStatement', { accountId }),
      window.api.call('bank:listBookLines', { accountId }),
      window.api.call('bank:summary', { accountId, asOf: Math.floor(Date.now() / 1000) }),
    ])
    if (s.ok) setStatement(s.lines)
    else fail(s.message)
    if (b.ok) setBook(b.lines)
    if (sum.ok) setSummary(sum.summary)
    setPickedRow(null)
    setPickedBook(null)
  }, [accountId, fail])

  useEffect(() => {
    void load()
  }, [load])

  const rows = showMatched ? statement : statement.filter((s) => s.journalLineId === null)
  const openBook = showMatched ? book : book.filter((b) => b.statementLineId === null)
  const row = statement.find((s) => s.id === pickedRow) ?? null
  const bookLine = book.find((b) => b.journalLineId === pickedBook) ?? null
  const canMatch =
    row !== null &&
    bookLine !== null &&
    row.journalLineId === null &&
    bookLine.statementLineId === null &&
    Number(row.amount) === Number(bookLine.amount)

  async function run<T extends { ok: true } | { ok: false; message: string }>(
    p: Promise<T>,
    ok?: (r: Extract<T, { ok: true }>) => void
  ) {
    const res = await p
    if (res.ok) ok?.(res as Extract<T, { ok: true }>)
    else fail((res as { message: string }).message)
    await load()
  }

  async function onFile(file: File) {
    const parsed = parseStatementCsv(await file.text())
    if (parsed.headers.length === 0 || parsed.records.length === 0) {
      fail(t('bank.import.empty'))
      return
    }
    setCsv({ parsed, mapping: guessMapping(parsed.headers) })
  }

  const preview = useMemo(
    () => (csv ? toStatementRows(csv.parsed, csv.mapping, locale) : null),
    [csv, locale]
  )

  async function importRows() {
    if (!csv || !preview || preview.rows.length === 0) return
    const rowsToSend = preview.rows
    setCsv(null)
    await run(window.api.call('bank:importStatement', { accountId, rows: rowsToSend }), (r) =>
      toast?.({
        title: t('bank.import.done', { imported: r.imported, duplicates: r.duplicates }),
      })
    )
  }

  const account = accounts.find((a) => a.accountId === accountId)

  // Until a statement is imported, importing is the next step, not matching.
  const hasStatement = statement.length > 0

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6" data-testid="bank-page">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('nav.bank')}</h1>
          <p className="text-sm text-muted-foreground">{t('bank.desc')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={accountId} onValueChange={setAccountId}>
            <SelectTrigger
              aria-label={t('bank.pickAccount')}
              className="w-64"
              data-testid="bank-account"
            >
              <SelectValue placeholder={t('bank.pickAccount')} />
            </SelectTrigger>
            <SelectContent>
              {accounts.map((a) => (
                <SelectItem key={a.accountId} value={a.accountId}>
                  {a.code} · {accountName(a.code, a.name)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <input
            aria-label={t('bank.import')}
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            data-testid="bank-file"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void onFile(file)
            }}
          />
          <Button
            variant={hasStatement ? 'outline' : 'default'}
            disabled={!accountId}
            onClick={() => fileRef.current?.click()}
            data-testid="bank-import"
          >
            <Upload className="size-4" aria-hidden />
            {t('bank.import')}
          </Button>
          <Button
            variant={hasStatement ? 'default' : 'outline'}
            disabled={!accountId || !hasStatement}
            onClick={() =>
              void run(window.api.call('bank:autoMatch', { accountId }), (r) =>
                toast?.({ title: t('bank.autoMatched', { count: r.matched }) })
              )
            }
            data-testid="bank-auto-match"
          >
            <Link2 className="size-4" aria-hidden />
            {t('bank.autoMatch')}
          </Button>
        </div>
      </header>

      {summary && account && (
        <div className="grid gap-3 sm:grid-cols-4" data-testid="bank-summary">
          <SummaryTile
            label={`${t('bank.sum.book')} · ${t('reportsHub.asOfLabel', { date: f.date(summary.asOf) })}`}
            value={f.amount(summary.bookBalance)}
          />
          <SummaryTile
            label={t('bank.sum.unmatchedBook', { count: summary.unmatchedBook.count })}
            value={f.amount(summary.unmatchedBook.total)}
          />
          <SummaryTile
            label={t('bank.sum.unmatchedStatement', { count: summary.unmatchedStatement.count })}
            value={f.amount(summary.unmatchedStatement.total)}
          />
          <SummaryTile
            label={t('bank.sum.expected')}
            value={f.amount(summary.expectedStatementBalance)}
            strong
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={showMatched}
            onChange={(e) => setShowMatched(e.target.checked)}
            data-testid="bank-show-matched"
          />
          {t('bank.showMatched')}
        </label>
        <Button
          size="sm"
          disabled={!canMatch}
          onClick={() =>
            row &&
            bookLine &&
            void run(
              window.api.call('bank:match', {
                statementLineId: row.id,
                journalLineId: bookLine.journalLineId,
              })
            )
          }
          data-testid="bank-match"
        >
          <Link2 className="size-4" aria-hidden />
          {t('bank.match')}
        </Button>
        {row && row.journalLineId === null && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setBooking(row)}
            data-testid="bank-book"
          >
            {t('bank.book')}
          </Button>
        )}
        {pickedRow && pickedBook && !canMatch && (
          <span className="text-sm text-muted-foreground">{t('bank.amountsDiffer')}</span>
        )}
      </div>

      <div className="grid min-h-72 flex-1 gap-4 lg:grid-cols-2 lg:grid-rows-[minmax(0,1fr)]">
        <Card className="flex min-h-0 flex-col">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t('bank.statement')}</CardTitle>
          </CardHeader>
          <CardContent className="max-h-[50vh] min-h-0 flex-1 overflow-auto p-0 lg:max-h-none">
            <LineTable
              testId="bank-statement"
              empty={t('bank.statementEmpty')}
              rows={rows.map((s) => ({
                id: s.id,
                date: f.date(s.txDate),
                text: s.description,
                sub: s.journalLineId ? `↔ ${s.matchedMemo ?? ''}` : (s.reference ?? ''),
                amount: s.amount,
                matched: s.journalLineId !== null,
                action: s.journalLineId ? (
                  <Button
                    aria-label={t('bank.unmatch')}
                    size="sm"
                    variant="ghost"
                    title={t('bank.unmatch')}
                    onClick={() =>
                      void run(window.api.call('bank:unmatch', { statementLineId: s.id }))
                    }
                  >
                    <Link2Off className="size-4" aria-hidden />
                  </Button>
                ) : null,
              }))}
              picked={pickedRow}
              onPick={(id) => setPickedRow(id === pickedRow ? null : id)}
              fmt={f.amount}
            />
          </CardContent>
        </Card>
        <Card className="flex min-h-0 flex-col">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t('bank.books')}</CardTitle>
          </CardHeader>
          <CardContent className="max-h-[50vh] min-h-0 flex-1 overflow-auto p-0 lg:max-h-none">
            <LineTable
              testId="bank-book-lines"
              empty={t('bank.booksEmpty')}
              rows={openBook.map((b) => ({
                id: b.journalLineId,
                date: f.date(b.tsUtc),
                text: b.memo,
                sub: '',
                amount: b.amount,
                matched: b.statementLineId !== null,
                action: null,
              }))}
              picked={pickedBook}
              onPick={(id) => setPickedBook(id === pickedBook ? null : id)}
              fmt={f.amount}
            />
          </CardContent>
        </Card>
      </div>

      <MappingDialog
        csv={csv}
        preview={preview}
        onChange={(mapping) => csv && setCsv({ ...csv, mapping })}
        onCancel={() => setCsv(null)}
        onImport={() => void importRows()}
      />
      <BookDialog
        line={booking}
        onClose={() => setBooking(null)}
        onDone={async () => {
          setBooking(null)
          await load()
        }}
        onError={fail}
      />
    </div>
  )
}

function SummaryTile({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="rounded-md border p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn('tabular-nums', strong ? 'text-lg font-semibold' : 'font-medium')}>
        {value}
      </div>
    </div>
  )
}

function LineTable(props: {
  testId: string
  empty: string
  rows: Array<{
    id: string
    date: string
    text: string
    sub: string
    amount: string
    matched: boolean
    action: React.ReactNode
  }>
  picked: string | null
  onPick: (id: string) => void
  fmt: (v: string) => string
}) {
  if (props.rows.length === 0) {
    return <p className="p-4 text-sm text-muted-foreground">{props.empty}</p>
  }
  return (
    <table className="w-full text-sm" data-testid={props.testId}>
      <tbody>
        {props.rows.map((r) => (
          <tr
            key={r.id}
            onClick={() => !r.matched && props.onPick(r.id)}
            className={cn(
              'border-t',
              r.matched ? 'text-muted-foreground' : 'cursor-pointer hover:bg-muted/50',
              props.picked === r.id && 'bg-primary/10'
            )}
            data-testid={`${props.testId}-${r.id}`}
          >
            <td className="whitespace-nowrap px-3 py-2">{r.date}</td>
            <td className="px-3 py-2">
              <div>{r.text}</div>
              {r.sub && <div className="text-xs text-muted-foreground">{r.sub}</div>}
            </td>
            <td
              className={cn(
                'whitespace-nowrap px-3 py-2 text-right tabular-nums',
                Number(r.amount) < 0 && 'text-destructive'
              )}
            >
              {props.fmt(r.amount)}
            </td>
            <td className="w-10 px-1 py-2 text-right">{r.action}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function MappingDialog(props: {
  csv: { parsed: ParsedStatement; mapping: StatementMapping } | null
  preview: ReturnType<typeof toStatementRows> | null
  onChange: (m: StatementMapping) => void
  onCancel: () => void
  onImport: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const { csv, preview } = props
  const headers = csv?.parsed.headers ?? []
  const m = csv?.mapping
  const pick = (key: keyof StatementMapping, optional: boolean) =>
    m && (
      <Field label={t(`bank.map.${key}`)}>
        {(p) => (
          <Select
            value={m[key] ?? NONE}
            onValueChange={(v) => props.onChange({ ...m, [key]: v === NONE ? null : v })}
          >
            <SelectTrigger id={p.id} data-testid={`bank-map-${key}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {optional && <SelectItem value={NONE}>–</SelectItem>}
              {headers.map((h) => (
                <SelectItem key={h} value={h}>
                  {h}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Field>
    )
  return (
    <Dialog open={csv !== null} onOpenChange={(o) => !o && props.onCancel()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('bank.import')}</DialogTitle>
          <DialogDescription>{t('bank.map.desc')}</DialogDescription>
        </DialogHeader>
        <div className="-mx-6 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6">
          <div className="grid gap-3 sm:grid-cols-3">
            {pick('date', false)}
            {pick('description', false)}
            {pick('reference', true)}
            {pick('amount', true)}
            {pick('debit', true)}
            {pick('credit', true)}
          </div>
          {preview && (
            <div className="text-sm" data-testid="bank-map-preview">
              <p className="font-medium">
                {t('bank.map.summary', {
                  rows: preview.rows.length,
                  errors: preview.errors.length,
                })}
              </p>
              {preview.errors.length > 0 && (
                <p className="text-destructive">
                  {preview.errors
                    .slice(0, 5)
                    .map((e) => t(`bank.map.error.${e.reason}`, { line: e.line }))
                    .join(' · ')}
                </p>
              )}
              <ul className="mt-2 divide-y rounded-md border">
                {preview.rows.slice(0, 5).map((r) => (
                  <li
                    key={`${r.date}-${r.description}-${r.amount}`}
                    className="flex gap-3 px-3 py-1.5"
                  >
                    <span className="whitespace-nowrap">{f.date(r.date)}</span>
                    <span className="flex-1 truncate">{r.description}</span>
                    <span className="tabular-nums">{f.amount(r.amount)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={props.onCancel}>
            {t('common.cancel')}
          </Button>
          <Button
            onClick={props.onImport}
            disabled={!preview || preview.rows.length === 0}
            data-testid="bank-map-import"
          >
            {t('bank.import.run', { count: preview?.rows.length ?? 0 })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BookDialog(props: {
  line: StatementLineInfo | null
  onClose: () => void
  onDone: () => Promise<void>
  onError: (message: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  const [accounts, setAccounts] = useState<Account[]>([])
  const [counter, setCounter] = useState('')
  const [memo, setMemo] = useState('')
  const { line } = props

  useEffect(() => {
    if (!line) return
    setMemo(line.description)
    setCounter('')
    void Promise.all([
      window.api.listAccounts({}),
      window.api.call('cashAccounts:list', { includeInactive: true }),
    ]).then(([all, cash]) => {
      const cashIds = new Set(cash.ok ? cash.accounts.map((a) => a.accountId) : [])
      setAccounts(all.accounts.filter((a) => a.isActive && !cashIds.has(a.id)))
    })
  }, [line])

  return (
    <Dialog open={line !== null} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('bank.book')}</DialogTitle>
          <DialogDescription>
            {line && `${f.date(line.txDate)} · ${line.description} · ${f.amount(line.amount)}`}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <Field label={t('bank.book.account')} hint={t('bank.book.accountHint')}>
            {(p) => (
              <Select value={counter} onValueChange={setCounter}>
                <SelectTrigger id={p.id} data-testid="bank-book-account">
                  <SelectValue placeholder={t('bank.book.pick')} />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.code} · {accountName(a.code, a.name)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label={t('bank.book.memo')}>
            <Input value={memo} onChange={(e) => setMemo(e.target.value)} />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            disabled={!counter || !line}
            onClick={async () => {
              if (!line) return
              const res = await window.api.call('bank:recordFromStatement', {
                statementLineId: line.id,
                counterAccountId: counter,
                memo,
              })
              if (!res.ok) props.onError(plainError(res))
              await props.onDone()
            }}
            data-testid="bank-book-save"
          >
            {t('bank.book.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
