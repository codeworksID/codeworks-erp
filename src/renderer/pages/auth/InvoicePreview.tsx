/**
 * A sample invoice on the brand side of first-run setup. It fills in while
 * the business step is typed, so people see what their answers are for.
 * It is a sketch of the paper, so it stays white in the dark theme.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { currencyDecimals, useFormatters } from '@renderer/lib/format'
import { findCountry } from '@shared/reference'

export interface BusinessDraft {
  name: string
  country: string
  currency: string
}

/** Currencies whose everyday prices run into the thousands. */
const LARGE_UNITS: ReadonlySet<string> = new Set(['IDR', 'VND', 'LAK', 'IRR', 'UZS', 'GNF', 'PYG'])

/** A price that looks ordinary in the currency; it is only an example. */
function samplePrice(currency: string): number {
  if (LARGE_UNITS.has(currency)) return 250_000
  return currencyDecimals(currency) === 0 ? 2_500 : 25
}

export function InvoicePreview({ business }: { business: BusinessDraft }) {
  const t = useT()
  const f = useFormatters()
  const price = samplePrice(business.currency)
  const total = f.money(price * 2, business.currency)
  return (
    <figure className="m-0" data-testid="setup-invoice-preview">
      <figcaption className="mb-3 text-sm text-white/80">{t('setup.preview.caption')}</figcaption>
      <div className="rounded-lg bg-white p-5 text-sm text-slate-900 shadow-lg">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <p className="line-clamp-2 break-words text-base font-semibold leading-snug">
              {business.name.trim() || t('setup.preview.company')}
            </p>
            <p className="mt-0.5 truncate text-xs text-slate-600">
              {findCountry(business.country)?.name ?? business.country}
            </p>
          </div>
          <div className="shrink-0 text-right text-xs text-slate-600">
            <p className="font-semibold text-slate-900">{t('setup.preview.invoice')}</p>
            <p className="mt-0.5 font-mono">INV-001</p>
            <p className="mt-0.5">{f.date(new Date())}</p>
          </div>
        </div>
        <dl className="m-0 mt-5 border-t border-slate-200">
          <div className="flex justify-between gap-4 border-b border-slate-200 py-2.5 text-xs">
            <dt>
              {t('setup.preview.item')}
              <span className="text-slate-600"> · {f.qty(2)} × </span>
              <span className="whitespace-nowrap text-slate-600">
                {f.money(price, business.currency)}
              </span>
            </dt>
            <dd className="m-0 whitespace-nowrap tabular-nums">{total}</dd>
          </div>
          <div className="flex justify-between gap-4 pt-2.5 font-semibold">
            <dt>{t('setup.preview.total')}</dt>
            <dd className="m-0 whitespace-nowrap tabular-nums">{total}</dd>
          </div>
        </dl>
      </div>
    </figure>
  )
}
