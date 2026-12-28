/**
 * PartyStatement — kartu piutang (customer) / kartu hutang (supplier).
 *
 * Date range (default: 1 January this year → today) → getCustomerStatement /
 * getSupplierStatement. Shows the opening balance, every movement with a
 * running balance (base currency, IDR) and the closing balance. Invoice /
 * bill and credit / debit note numbers open their detail routes.
 * Print, PDF and CSV export the same rows.
 */

import { EmailButton } from '@renderer/components/mail/EmailButton'
import { Button } from '@renderer/components/ui/button'
import { type DateRange, DateRangePicker } from '@renderer/components/ui/date-range-picker'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { dateInputToEpochSeconds, toDateInputValue, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { useOptionalRoute } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { PartyStatement as Statement, StatementRow } from '@shared/ipc'
import Decimal from 'decimal.js'
import { FileDown, Printer, Sheet } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { adapterFor, type PartyKind } from './partyConfig'
import { buildReportHtml, downloadCsv, printReport, saveReportPdf } from './reportExport'

export function defaultStatementRange(now: Date = new Date()): DateRange {
  return {
    from: toDateInputValue(new Date(now.getFullYear(), 0, 1)),
    to: toDateInputValue(now),
  }
}

/** Plain numeric CSV value ("1500000", "12.5"). */
function csvNumber(v: string): string {
  try {
    return new Decimal(v || '0').toDecimalPlaces(2).toFixed()
  } catch {
    return '0'
  }
}

function isZero(v: string): boolean {
  try {
    return new Decimal(v || '0').isZero()
  } catch {
    return true
  }
}

export interface PartyStatementProps {
  kind: PartyKind
  partyId: string
  partyName: string
  partyCode?: string | undefined
  partyEmail?: string | null | undefined
  /** Bump to force a reload (after a payment). */
  reloadKey?: number
  now?: Date
}

export function PartyStatementView({
  kind,
  partyId,
  partyName,
  partyCode,
  partyEmail,
  reloadKey = 0,
  now,
}: PartyStatementProps) {
  const t = useT()
  const f = useFormatters()
  const { locale } = useLocale()
  const route = useOptionalRoute()
  const toast = useOptionalToast()?.toast
  const adapter = adapterFor(kind)
  const isCustomer = kind === 'customer'

  const [range, setRange] = useState<DateRange>(() => defaultStatementRange(now))
  const [statement, setStatement] = useState<Statement | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'print' | 'pdf' | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const from = dateInputToEpochSeconds(range.from) ?? undefined
      const to = dateInputToEpochSeconds(range.to, { endOfDay: true }) ?? undefined
      const res = await adapter.statement(partyId, from, to)
      if (res.ok) setStatement(res.statement)
      else setError(plainError(res))
    } catch (err) {
      setError(plainError(err))
    } finally {
      setLoading(false)
    }
  }, [adapter, partyId, range.from, range.to])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey forces a refetch
  useEffect(() => {
    void load()
  }, [load, reloadKey])

  const typeLabel = useCallback(
    (row: StatementRow): string => {
      switch (row.refType) {
        case 'invoice':
          return isCustomer ? t('masters.stmt.type.invoice') : t('masters.stmt.type.bill')
        case 'invoice_void':
          return isCustomer ? t('masters.stmt.type.invoiceVoid') : t('masters.stmt.type.billVoid')
        case 'payment':
          return isCustomer ? t('masters.stmt.type.receipt') : t('masters.stmt.type.payment')
        case 'payment_void':
          return t('masters.stmt.type.paymentVoid')
        case 'credit_note':
          return isCustomer ? t('masters.stmt.type.creditNote') : t('masters.stmt.type.debitNote')
        case 'credit_note_void':
          return isCustomer
            ? t('masters.stmt.type.creditNoteVoid')
            : t('masters.stmt.type.debitNoteVoid')
      }
    },
    [isCustomer, t]
  )

  const openRow = useCallback(
    (row: StatementRow) => {
      if (!route) return
      if (row.refType === 'invoice' || row.refType === 'invoice_void') {
        route.navigate(isCustomer ? 'invoiceDetail' : 'billDetail', { id: row.refId })
      } else if (row.refType === 'credit_note' || row.refType === 'credit_note_void') {
        route.navigate(isCustomer ? 'creditNoteDetail' : 'debitNoteDetail', { id: row.refId })
      }
    },
    [isCustomer, route]
  )

  const title = isCustomer ? t('masters.stmt.customerTitle') : t('masters.stmt.supplierTitle')
  const headers = useMemo(
    () => [
      t('masters.doc.date'),
      t('masters.doc.number'),
      t('masters.stmt.description'),
      t('masters.stmt.debit'),
      t('masters.stmt.credit'),
      t('masters.stmt.balance'),
    ],
    [t]
  )
  const period = `${f.date(range.from) || '…'} – ${f.date(range.to) || '…'}`
  const rows = statement?.rows ?? []

  const describe = (r: StatementRow) =>
    [typeLabel(r), r.reference].filter((x) => x && String(x).trim()).join(' · ')

  const buildHtml = () =>
    buildReportHtml({
      title,
      lang: locale,
      meta: [
        `${partyName}${partyCode ? ` (${partyCode})` : ''}`,
        t('masters.stmt.periodLine', { period }),
        t('masters.stmt.currencyLine', { currency: statement?.baseCurrency ?? baseCurrency() }),
      ],
      headers,
      numericColumns: [3, 4, 5],
      headRows: [
        ['', '', t('masters.stmt.opening'), '', '', f.money(statement?.openingBalanceBase ?? '0')],
      ],
      rows: rows.map((r) => [
        f.date(r.date),
        r.documentNumber ?? '',
        describe(r),
        isZero(r.debitBase) ? '' : f.money(r.debitBase),
        isZero(r.creditBase) ? '' : f.money(r.creditBase),
        f.money(r.balanceBase),
      ]),
      footerRows: [
        ['', '', t('masters.stmt.closing'), '', '', f.money(statement?.closingBalanceBase ?? '0')],
      ],
    })

  const fileBase = `${isCustomer ? 'kartu-piutang' : 'kartu-hutang'}-${partyCode ?? partyName}-${range.from}-${range.to}`

  const onPrint = async () => {
    setBusy('print')
    const err = await printReport(buildHtml(), title)
    setBusy(null)
    if (err)
      toast?.({ title: t('masters.stmt.printFailed'), description: err, variant: 'destructive' })
  }

  const onPdf = async () => {
    setBusy('pdf')
    const res = await saveReportPdf(buildHtml(), fileBase)
    setBusy(null)
    if ('path' in res) toast?.({ title: t('reports.pdfSaved'), description: res.path })
    else
      toast?.({
        title: t('reports.pdfUnavailable'),
        description: res.fallbackPath
          ? t('reports.pdfHtmlSavedAt', { path: res.fallbackPath })
          : res.error,
        variant: 'destructive',
      })
  }

  const onCsv = () => {
    downloadCsv(
      fileBase,
      [...headers, t('masters.stmt.currency')],
      [
        [
          '',
          '',
          t('masters.stmt.opening'),
          '',
          '',
          csvNumber(statement?.openingBalanceBase ?? '0'),
          statement?.baseCurrency ?? baseCurrency(),
        ],
        ...rows.map((r) => [
          toDateInputValue(r.date),
          r.documentNumber ?? '',
          describe(r),
          csvNumber(r.debitBase),
          csvNumber(r.creditBase),
          csvNumber(r.balanceBase),
          statement?.baseCurrency ?? baseCurrency(),
        ]),
        [
          '',
          '',
          t('masters.stmt.closing'),
          '',
          '',
          csvNumber(statement?.closingBalanceBase ?? '0'),
          statement?.baseCurrency ?? baseCurrency(),
        ],
      ]
    )
  }

  const linkable = (r: StatementRow) =>
    r.refType.startsWith('invoice') || r.refType.startsWith('credit_note')

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="party-statement">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <DateRangePicker value={range} onChange={setRange} now={now} testId="statement-range" />
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onPrint()}
            disabled={busy !== null || !statement}
            data-testid="statement-print"
          >
            <Printer className="h-4 w-4" aria-hidden />
            {t('masters.stmt.print')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onPdf()}
            disabled={busy !== null || !statement}
            data-testid="statement-pdf"
          >
            <FileDown className="h-4 w-4" aria-hidden />
            {t('common.pdf')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCsv}
            disabled={!statement}
            data-testid="statement-csv"
          >
            <Sheet className="h-4 w-4" aria-hidden />
            {t('common.csv')}
          </Button>
          {isCustomer && (
            <EmailButton
              target={{
                documentType: 'customer_statement',
                documentId: partyId,
                documentNumber: partyName,
                defaultTo: partyEmail,
              }}
              getHtml={buildHtml}
              disabled={!statement}
            />
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm" data-testid="statement-table">
          <thead className="sticky top-0 z-10 bg-muted/80 text-xs text-muted-foreground backdrop-blur">
            <tr className="border-b">
              {headers.map((h, i) => (
                <th
                  key={h}
                  className={cn('px-3 py-2 font-medium', i >= 3 ? 'text-right' : 'text-left')}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="border-b bg-muted/30 font-medium" data-testid="statement-opening">
              <td className="px-3 py-2 whitespace-nowrap">{f.date(range.from) || '–'}</td>
              <td className="px-3 py-2" />
              <td className="px-3 py-2">{t('masters.stmt.opening')}</td>
              <td className="px-3 py-2" />
              <td className="px-3 py-2" />
              <td className="px-3 py-2 text-right tabular-nums">
                {f.money(statement?.openingBalanceBase ?? '0')}
              </td>
            </tr>
            {loading && rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                  <LoadingText />
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-3 py-6 text-center text-muted-foreground"
                  data-testid="statement-empty"
                >
                  {t('masters.stmt.empty')}
                </td>
              </tr>
            ) : (
              rows.map((r, idx) => (
                <tr
                  key={`${r.refType}-${r.refId}-${r.date}`}
                  className="border-b last:border-0 hover:bg-muted/30"
                  data-testid={`statement-row-${idx}`}
                >
                  <td className="px-3 py-1.5 whitespace-nowrap">{f.date(r.date)}</td>
                  <td className="px-3 py-1.5 font-mono text-xs">
                    {r.documentNumber && linkable(r) && route ? (
                      <button
                        type="button"
                        className="text-primary hover:underline"
                        onClick={() => openRow(r)}
                      >
                        {r.documentNumber}
                      </button>
                    ) : (
                      (r.documentNumber ?? '–')
                    )}
                  </td>
                  <td className="px-3 py-1.5">
                    <span>{typeLabel(r)}</span>
                    {r.reference && <span className="text-muted-foreground"> · {r.reference}</span>}
                    {r.currencyCode !== (statement?.baseCurrency ?? baseCurrency()) && (
                      <span className="block text-xs text-muted-foreground">
                        {f.money(isZero(r.debit) ? r.credit : r.debit, r.currencyCode)}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {isZero(r.debitBase) ? '' : f.money(r.debitBase)}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {isZero(r.creditBase) ? '' : f.money(r.creditBase)}
                  </td>
                  <td className="px-3 py-1.5 text-right font-medium tabular-nums">
                    {f.money(r.balanceBase)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
          <tfoot>
            <tr className="border-t bg-muted/40 font-semibold" data-testid="statement-closing">
              <td className="px-3 py-2 whitespace-nowrap">{f.date(range.to) || '–'}</td>
              <td className="px-3 py-2" />
              <td className="px-3 py-2">{t('masters.stmt.closing')}</td>
              <td className="px-3 py-2" />
              <td className="px-3 py-2" />
              <td className="px-3 py-2 text-right tabular-nums">
                {f.money(statement?.closingBalanceBase ?? '0')}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  )
}
