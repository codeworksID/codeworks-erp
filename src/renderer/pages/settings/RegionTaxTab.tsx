/**
 * RegionTaxTab — Settings → "Region and tax" (plan todo 16, design D2-D5).
 *
 * Region is editable until documents or journal entries exist (`locked`).
 * Currencies are switched on/off from the catalogue; tax codes can be added
 * or edited and chosen as the sales/purchase defaults; the printed paper
 * size defaults to Letter for US/CA companies.
 */

import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Combobox } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { countryTimeZone } from '@renderer/lib/countryZones'
import { fetchRemoteTemplateConfig, saveTemplateConfig } from '@renderer/lib/documentTemplateConfig'
import { plainError } from '@renderer/lib/plainError'
import {
  DOC_PAPER_SIZES,
  DOC_TEMPLATE_SETTING_KEY,
  type DocumentLayoutConfig,
  type InvoiceTemplateConfig,
} from '@shared/documentTemplateSchema'
import type {
  CurrencyInfo,
  RegionInfo,
  TaxCodeInfo,
  TaxDefaultsInfo,
} from '@shared/ipc-modules/global'
import { countries, currencies as currencyCatalogue, findCountry } from '@shared/reference'
import { Check, Globe, Pencil, Plus, Save } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react'

const COUNTRY_OPTIONS = countries().map((c) => ({
  value: c.code,
  label: `${c.code} · ${c.name}`,
}))

const CURRENCY_OPTIONS = currencyCatalogue().map((c) => ({
  value: c.code,
  label: `${c.code} · ${c.name}`,
  description: c.symbol,
}))

const NONE_VALUE = '__none__'

function defaultPaper(country: string): DocumentLayoutConfig['paperSize'] {
  return country === 'US' || country === 'CA' ? 'Letter' : 'A4'
}

interface TaxDraft {
  id?: string
  code: string
  name: string
  rate: string
  kind: 'sales' | 'purchase' | 'both'
  isWithholding: boolean
  outputAccountCode: string
  inputAccountCode: string
  isActive: boolean
}

const EMPTY_TAX_DRAFT: TaxDraft = {
  code: '',
  name: '',
  rate: '0',
  kind: 'both',
  isWithholding: false,
  outputAccountCode: '',
  inputAccountCode: '',
  isActive: true,
}

function Switch({
  checked,
  onChange,
  disabled,
  testId,
  label,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  testId: string
  label: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-primary' : 'bg-muted-foreground/30'
      }`}
    >
      <span
        className={`inline-block size-4 rounded-full bg-background transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  )
}

export function RegionTaxTab({ isAdmin }: { isAdmin: boolean }) {
  const t = useT()
  const { intlTag } = useLocale()
  const { toast } = useOptionalToast() ?? {}

  const [region, setRegion] = useState<RegionInfo | null>(null)
  const [country, setCountry] = useState('ID')
  const [baseCurrency, setBaseCurrency] = useState('IDR')
  const [timezone, setTimezone] = useState('Asia/Jakarta')
  const [fiscalMonth, setFiscalMonth] = useState('1')
  const [regionBusy, setRegionBusy] = useState(false)

  const [currencies, setCurrencies] = useState<CurrencyInfo[]>([])
  const [taxCodes, setTaxCodes] = useState<TaxCodeInfo[]>([])
  const [defaults, setDefaults] = useState<TaxDefaultsInfo>({
    salesCodeId: null,
    purchaseCodeId: null,
  })

  const [dialogOpen, setDialogOpen] = useState(false)
  const [draft, setDraft] = useState<TaxDraft>(EMPTY_TAX_DRAFT)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [taxBusy, setTaxBusy] = useState(false)

  const [templateConfig, setTemplateConfig] = useState<InvoiceTemplateConfig | null>(null)
  const [paperSize, setPaperSize] = useState<DocumentLayoutConfig['paperSize']>('A4')
  const [paperStored, setPaperStored] = useState(false)

  const loadTaxes = useCallback(async () => {
    const res = await window.api.call('taxes:list', { includeInactive: true })
    if (res.ok) {
      setTaxCodes(res.taxCodes)
      setDefaults(res.defaults)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [regionRes, currencyRes, taxesRes, settingsRes, cfg] = await Promise.all([
          window.api.call('region:get', {}),
          window.api.call('currencies:list', { includeInactive: true }),
          window.api.call('taxes:list', { includeInactive: true }),
          window.api.getSettings({}),
          fetchRemoteTemplateConfig(),
        ])
        if (cancelled) return
        if (regionRes.ok) {
          setRegion(regionRes)
          setCountry(regionRes.country)
          setBaseCurrency(regionRes.baseCurrency)
          setTimezone(regionRes.timezone)
          setFiscalMonth(String(regionRes.fiscalYearStartMonth))
        }
        if (currencyRes.ok) setCurrencies(currencyRes.currencies)
        if (taxesRes.ok) {
          setTaxCodes(taxesRes.taxCodes)
          setDefaults(taxesRes.defaults)
        }
        const stored =
          settingsRes.ok &&
          settingsRes.settings.some((setting) => setting.key === DOC_TEMPLATE_SETTING_KEY)
        const initialCountry = regionRes.ok ? regionRes.country : 'ID'
        setTemplateConfig(cfg)
        setPaperStored(stored)
        setPaperSize(stored ? cfg.layout.paperSize : defaultPaper(initialCountry))
      } catch {
        // Missing channel in isolated tests: keep safe defaults.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const monthOptions = useMemo(
    () =>
      Array.from({ length: 12 }, (_, i) => ({
        value: String(i + 1),
        label: new Intl.DateTimeFormat(intlTag, { month: 'long', timeZone: 'UTC' }).format(
          new Date(Date.UTC(2020, i, 1))
        ),
      })),
    [intlTag]
  )

  const locked = region?.locked ?? false
  const readOnly = locked || !isAdmin

  function onCountryChange(next: string) {
    setCountry(next)
    const found = findCountry(next)
    if (found) setBaseCurrency(found.currency)
    setTimezone(countryTimeZone(next))
  }

  async function onApplyRegion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (regionBusy || readOnly) return
    setRegionBusy(true)
    try {
      const res = await window.api.call('region:apply', {
        country,
        baseCurrency,
        timezone: timezone.trim(),
        fiscalYearStartMonth: Number(fiscalMonth),
      })
      if (!res.ok) {
        toast?.({
          title: t('settings.region.title'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      setRegion(res)
      setCountry(res.country)
      setBaseCurrency(res.baseCurrency)
      setTimezone(res.timezone)
      setFiscalMonth(String(res.fiscalYearStartMonth))
      if (!paperStored) setPaperSize(defaultPaper(res.country))
      await loadTaxes()
      const currencyRes = await window.api.call('currencies:list', { includeInactive: true })
      if (currencyRes.ok) setCurrencies(currencyRes.currencies)
      toast?.({ title: t('settings.region.saved') })
    } catch {
      toast?.({ title: t('settings.region.title'), variant: 'destructive' })
    } finally {
      setRegionBusy(false)
    }
  }

  async function onToggleCurrency(code: string, isActive: boolean) {
    if (!isAdmin) return
    try {
      const res = await window.api.call('currencies:setActive', { code, isActive })
      if (!res.ok) {
        toast?.({
          title: t('settings.currencies.title'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      setCurrencies((prev) =>
        prev.map((currency) => (currency.code === res.currency.code ? res.currency : currency))
      )
      toast?.({ title: t('settings.currencies.updated') })
    } catch {
      toast?.({ title: t('settings.currencies.title'), variant: 'destructive' })
    }
  }

  async function onSaveDefaults(salesCodeId: string | null, purchaseCodeId: string | null) {
    if (!isAdmin) return
    try {
      const res = await window.api.call('taxes:setDefaults', {
        salesCodeId,
        purchaseCodeId,
      })
      if (!res.ok) {
        toast?.({
          title: t('settings.taxes.title'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      setTaxCodes(res.taxCodes)
      setDefaults(res.defaults)
      toast?.({ title: t('settings.taxes.defaultsSaved') })
    } catch {
      toast?.({ title: t('settings.taxes.title'), variant: 'destructive' })
    }
  }

  function openAddTax() {
    setDraft(EMPTY_TAX_DRAFT)
    setDialogError(null)
    setDialogOpen(true)
  }

  function openEditTax(tax: TaxCodeInfo) {
    setDraft({
      id: tax.id,
      code: tax.code,
      name: tax.name,
      rate: tax.rate,
      kind: tax.kind,
      isWithholding: tax.isWithholding,
      outputAccountCode: tax.outputAccountCode ?? '',
      inputAccountCode: tax.inputAccountCode ?? '',
      isActive: tax.isActive,
    })
    setDialogError(null)
    setDialogOpen(true)
  }

  async function onSaveTax(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (taxBusy || !isAdmin) return
    setTaxBusy(true)
    setDialogError(null)
    try {
      const payload = {
        ...(draft.id !== undefined ? { id: draft.id } : {}),
        code: draft.code.trim(),
        name: draft.name.trim(),
        rate: draft.rate.trim(),
        kind: draft.kind,
        isWithholding: draft.isWithholding,
        outputAccountCode: draft.outputAccountCode.trim() || null,
        inputAccountCode: draft.inputAccountCode.trim() || null,
        isActive: draft.isActive,
      }
      const res = await window.api.call('taxes:save', payload)
      if (!res.ok) {
        setDialogError(plainError(res))
        return
      }
      setDialogOpen(false)
      await loadTaxes()
      toast?.({ title: t('settings.taxes.saved') })
    } catch {
      setDialogError(t('settings.taxes.title'))
    } finally {
      setTaxBusy(false)
    }
  }

  async function onPaperChange(next: DocumentLayoutConfig['paperSize']) {
    if (!isAdmin) return
    const base = templateConfig ?? (await fetchRemoteTemplateConfig())
    const updated: InvoiceTemplateConfig = {
      ...base,
      layout: { ...base.layout, paperSize: next },
    }
    const res = await saveTemplateConfig(updated)
    if (!res.ok) {
      toast?.({ title: t('settings.paper.title'), description: res.reason, variant: 'destructive' })
      return
    }
    setTemplateConfig(updated)
    setPaperSize(next)
    setPaperStored(true)
    toast?.({ title: t('settings.paper.saved') })
  }

  return (
    <div className="grid gap-4" data-testid="region-tax-tab">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Globe className="size-4" aria-hidden />
            {t('settings.region.title')}
          </CardTitle>
          <CardDescription>{t('settings.region.desc')}</CardDescription>
        </CardHeader>
        <CardContent>
          {region === null ? null : (
            <form onSubmit={onApplyRegion} className="grid gap-4">
              {locked && (
                <div
                  className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs font-medium text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
                  data-testid="region-locked"
                >
                  {t('settings.region.locked')}
                </div>
              )}
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="region-country">{t('setup.region.country')}</Label>
                  <Combobox
                    id="region-country"
                    testId="region-country"
                    options={COUNTRY_OPTIONS}
                    value={country}
                    onChange={onCountryChange}
                    disabled={readOnly}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="region-currency">{t('setup.region.currency')}</Label>
                  <Combobox
                    id="region-currency"
                    testId="region-currency"
                    options={CURRENCY_OPTIONS}
                    value={baseCurrency}
                    onChange={setBaseCurrency}
                    disabled={readOnly}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="region-timezone">{t('setup.region.timezone')}</Label>
                  <Input
                    id="region-timezone"
                    data-testid="region-timezone"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    disabled={readOnly}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="region-fiscal-month">
                    {t('settings.region.fiscalYearStart')}
                  </Label>
                  <Select value={fiscalMonth} onValueChange={setFiscalMonth} disabled={readOnly}>
                    <SelectTrigger id="region-fiscal-month" data-testid="region-fiscal-month">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {monthOptions.map((month) => (
                        <SelectItem key={month.value} value={month.value}>
                          {month.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <p className="text-sm font-medium leading-none">
                    {t('settings.region.taxLabel')}
                  </p>
                  <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
                    {region.taxLabel}
                  </div>
                </div>
                <div className="grid gap-1.5">
                  <p className="text-sm font-medium leading-none">
                    {t('settings.region.taxIdLabel')}
                  </p>
                  <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
                    {region.taxIdLabel}
                  </div>
                </div>
              </div>
              {!readOnly && (
                <div>
                  <Button type="submit" disabled={regionBusy} data-testid="region-apply">
                    <Save className="size-4" aria-hidden />
                    {t('settings.region.save')}
                  </Button>
                </div>
              )}
            </form>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('settings.currencies.title')}</CardTitle>
          <CardDescription>{t('settings.currencies.desc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="max-h-80 overflow-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted/80 text-left text-xs text-muted-foreground backdrop-blur">
                <tr>
                  <th className="p-2">{t('settings.currencies.code')}</th>
                  <th className="p-2">{t('settings.currencies.name')}</th>
                  <th className="p-2">{t('settings.currencies.symbol')}</th>
                  <th className="p-2">{t('settings.currencies.decimals')}</th>
                  <th className="p-2">{t('settings.currencies.active')}</th>
                </tr>
              </thead>
              <tbody>
                {currencies.map((currency) => (
                  <tr key={currency.code} className="border-t">
                    <td className="p-2 font-mono">{currency.code}</td>
                    <td className="p-2">{currency.name}</td>
                    <td className="p-2">{currency.symbol}</td>
                    <td className="p-2">{currency.decimalPlaces}</td>
                    <td className="p-2">
                      <Switch
                        checked={currency.isActive}
                        onChange={(next) => void onToggleCurrency(currency.code, next)}
                        disabled={
                          !isAdmin || currency.code === (region?.baseCurrency ?? baseCurrency)
                        }
                        testId={`currency-switch-${currency.code}`}
                        label={currency.code}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('settings.taxes.title')}</CardTitle>
          <CardDescription>{t('settings.taxes.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="tax-default-sales">{t('settings.taxes.defaultSales')}</Label>
              <Select
                value={defaults.salesCodeId ?? NONE_VALUE}
                onValueChange={(value) =>
                  void onSaveDefaults(value === NONE_VALUE ? null : value, defaults.purchaseCodeId)
                }
                disabled={!isAdmin}
              >
                <SelectTrigger id="tax-default-sales" data-testid="tax-default-sales">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_VALUE}>{t('settings.taxes.none')}</SelectItem>
                  {taxCodes.map((tax) => (
                    <SelectItem key={tax.id} value={tax.id}>
                      {tax.code} · {tax.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="tax-default-purchase">{t('settings.taxes.defaultPurchase')}</Label>
              <Select
                value={defaults.purchaseCodeId ?? NONE_VALUE}
                onValueChange={(value) =>
                  void onSaveDefaults(defaults.salesCodeId, value === NONE_VALUE ? null : value)
                }
                disabled={!isAdmin}
              >
                <SelectTrigger id="tax-default-purchase" data-testid="tax-default-purchase">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_VALUE}>{t('settings.taxes.none')}</SelectItem>
                  {taxCodes.map((tax) => (
                    <SelectItem key={tax.id} value={tax.id}>
                      {tax.code} · {tax.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={openAddTax}
              disabled={!isAdmin}
              data-testid="tax-add"
            >
              <Plus className="size-4" aria-hidden />
              {t('settings.taxes.add')}
            </Button>
          </div>

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="p-2">{t('settings.taxes.code')}</th>
                  <th className="p-2">{t('settings.taxes.name')}</th>
                  <th className="p-2">{t('settings.taxes.rate')}</th>
                  <th className="p-2">{t('settings.taxes.kind')}</th>
                  <th className="p-2">{t('settings.taxes.withholding')}</th>
                  <th className="p-2">{t('settings.taxes.active')}</th>
                  <th className="p-2">{t('settings.taxes.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {taxCodes.length === 0 ? (
                  <tr>
                    <td className="p-3 text-muted-foreground" colSpan={7}>
                      {t('settings.taxes.empty')}
                    </td>
                  </tr>
                ) : (
                  taxCodes.map((tax) => (
                    <tr key={tax.id} className="border-t" data-testid={`tax-row-${tax.id}`}>
                      <td className="p-2 font-mono">{tax.code}</td>
                      <td className="p-2">{tax.name}</td>
                      <td className="p-2 tabular-nums">{tax.rate}%</td>
                      <td className="p-2">{t(`settings.taxes.kind.${tax.kind}`)}</td>
                      <td className="p-2">
                        {tax.isWithholding ? t('common.yes') : t('common.no')}
                      </td>
                      <td className="p-2">
                        {tax.isActive ? t('common.yes') : t('settings.taxes.inactive')}
                      </td>
                      <td className="p-2">
                        <Button
                          aria-label={`${t('settings.taxes.edit')}: ${tax.name}`}
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => openEditTax(tax)}
                          disabled={!isAdmin}
                          data-testid={`tax-edit-${tax.id}`}
                        >
                          <Pencil className="size-4" aria-hidden />
                        </Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('settings.paper.title')}</CardTitle>
          <CardDescription>{t('settings.paper.desc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid max-w-xs gap-1.5">
            <Label htmlFor="paper-size-select">{t('settings.paper.title')}</Label>
            <Select
              value={paperSize}
              onValueChange={(value) => {
                if (DOC_PAPER_SIZES.includes(value as DocumentLayoutConfig['paperSize'])) {
                  void onPaperChange(value as DocumentLayoutConfig['paperSize'])
                }
              }}
              disabled={!isAdmin}
            >
              <SelectTrigger id="paper-size-select" data-testid="paper-size-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DOC_PAPER_SIZES.map((size) => (
                  <SelectItem key={size} value={size}>
                    {size}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent data-testid="tax-dialog">
          <DialogHeader>
            <DialogTitle>
              {draft.id ? t('settings.taxes.edit') : t('settings.taxes.add')}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={onSaveTax} className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="tax-code">{t('settings.taxes.code')}</Label>
                <Input
                  id="tax-code"
                  data-testid="tax-code"
                  value={draft.code}
                  onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                  required
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="tax-rate">{t('settings.taxes.rate')}</Label>
                <Input
                  id="tax-rate"
                  data-testid="tax-rate"
                  value={draft.rate}
                  onChange={(e) => setDraft({ ...draft, rate: e.target.value })}
                  inputMode="decimal"
                  required
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="tax-name">{t('settings.taxes.name')}</Label>
              <Input
                id="tax-name"
                data-testid="tax-name"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                required
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="tax-kind">{t('settings.taxes.kind')}</Label>
                <Select
                  value={draft.kind}
                  onValueChange={(value) => setDraft({ ...draft, kind: value as TaxDraft['kind'] })}
                >
                  <SelectTrigger id="tax-kind" data-testid="tax-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sales">{t('settings.taxes.kind.sales')}</SelectItem>
                    <SelectItem value="purchase">{t('settings.taxes.kind.purchase')}</SelectItem>
                    <SelectItem value="both">{t('settings.taxes.kind.both')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="tax-output-account">{t('settings.taxes.outputAccount')}</Label>
                <Input
                  id="tax-output-account"
                  data-testid="tax-output-account"
                  value={draft.outputAccountCode}
                  onChange={(e) => setDraft({ ...draft, outputAccountCode: e.target.value })}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="tax-input-account">{t('settings.taxes.inputAccount')}</Label>
                <Input
                  id="tax-input-account"
                  data-testid="tax-input-account"
                  value={draft.inputAccountCode}
                  onChange={(e) => setDraft({ ...draft, inputAccountCode: e.target.value })}
                />
              </div>
              <div className="flex items-end gap-4 pb-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    data-testid="tax-withholding"
                    checked={draft.isWithholding}
                    onChange={(e) => setDraft({ ...draft, isWithholding: e.target.checked })}
                  />
                  {t('settings.taxes.withholding')}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    data-testid="tax-active"
                    checked={draft.isActive}
                    onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
                  />
                  {t('settings.taxes.active')}
                </label>
              </div>
            </div>
            {dialogError !== null && (
              <div
                role="alert"
                data-testid="tax-dialog-error"
                className="rounded-lg border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
              >
                {dialogError}
              </div>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDialogOpen(false)}
                data-testid="tax-cancel"
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={taxBusy} data-testid="tax-save">
                <Check className="size-4" aria-hidden />
                {t('common.save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
