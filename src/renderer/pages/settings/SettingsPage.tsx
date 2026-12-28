/**
 * SettingsPage — the `/settings` route's body.
 *
 * Tabs (the header description follows the active tab):
 *   - Localization : language (LocaleProvider.setLocale), display currency
 *                    (IDR), detected timezone.
 *   - Document design (InvoiceDesignerTab).
 *   - Numbering    : every sequence type incl. credit / debit notes, stock
 *                    adjustments and transfers (sequences:list / update).
 *   - Companies    : the companies of this install (CompaniesTab, admins).
 *   - FX Rates     : rates against IDR (fx:list / refresh / setRate).
 *
 * Backup has its own route; the header links there (plus Users and
 * Company profile for admins) instead of duplicating it as a tab. Admins
 * also get a "Support bundle" button (`support:generateBundle`).
 *
 * Test ids: settings-page, settings-description, settings-tabs-list,
 * tab-<id>, tab-content-<id>, settings-link-{backup,users,company},
 * settings-support-bundle,
 * locale-select, currency-value, timezone-value, sequence-*, fx-*.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { isLocale, useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { consumeRequestedSettingsTab, SETTINGS_TAB_EVENT } from '@renderer/lib/navigation'
import { plainError } from '@renderer/lib/plainError'
import {
  AVAILABLE_VARIABLES,
  DEFAULT_RESET_POLICY,
  DEFAULT_SEQUENCE_PATTERNS,
  formatDocumentCode,
  RESET_POLICIES,
  SEQUENCE_META,
  SEQUENCE_TYPES,
  type SequenceCategory,
  type SequenceResetPolicy,
  type SequenceType,
  validateSequencePattern,
} from '@renderer/lib/sequenceUtils'
import { cn } from '@renderer/lib/utils'
import { useOptionalRoute } from '@renderer/router'
import { useCompanies } from '@renderer/state/Companies'
import { DisplayCurrencyProvider } from '@renderer/state/DisplayCurrency'
import { baseCurrency } from '@renderer/state/Region'
import type { FxRate } from '@shared/ipc'
import { LOCALE_NAMES, LOCALE_TAGS, UI_LOCALES } from '@shared/locales'
import { Building2, Database, Eye, LifeBuoy, RefreshCw, RotateCcw, Save, Users } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { CompaniesTab } from './CompaniesTab'
import { EinvoicingTab } from './EinvoicingTab'
import { EmailSettingsTab } from './EmailSettingsTab'
import { InvoiceDesignerTab } from './InvoiceDesignerTab'
import { ModulesTab } from './ModulesTab'
import { PrintingCard } from './PrintingCard'
import { RegionTaxTab } from './RegionTaxTab'

/** Number and date formats offered: one per language, plus two English ones. */
const FORMAT_TAGS = [...Object.values(LOCALE_TAGS), 'en-GB', 'en-IN'].sort()

type SettingsTab =
  | 'localization'
  | 'docDesigner'
  | 'numbering'
  | 'fxRates'
  | 'regionTax'
  | 'einvoicing'
  | 'email'
  | 'modules'
  | 'companies'

const SETTINGS_TABS: readonly SettingsTab[] = [
  'localization',
  'docDesigner',
  'numbering',
  'fxRates',
  'regionTax',
  'einvoicing',
  'email',
  'modules',
  'companies',
]

/** The tab another screen asked for, when it exists. */
function requestedTab(): SettingsTab | null {
  const requested = consumeRequestedSettingsTab()
  return SETTINGS_TABS.find((id) => id === requested) ?? null
}

export function SettingsPage() {
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  const route = useOptionalRoute()
  const auth = useOptionalAuth()
  // Outside the auth shell (tests) treat the viewer as admin; main enforces it anyway.
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  // Deep links (e.g. "Edit design & logo" in the document preview) can
  // request a specific tab for this mount. Backup has its own route, so
  // such a request falls back to the first tab.
  const [tab, setTab] = useState<SettingsTab>(() => requestedTab() ?? 'localization')
  useEffect(() => {
    const onRequest = () => setTab((open) => requestedTab() ?? open)
    window.addEventListener(SETTINGS_TAB_EVENT, onRequest)
    return () => window.removeEventListener(SETTINGS_TAB_EVENT, onRequest)
  }, [])
  // Backups and the support bundle cover the whole install.
  const { isHomeAdmin } = useCompanies()
  const [bundleBusy, setBundleBusy] = useState(false)

  const onGenerateBundle = useCallback(async () => {
    setBundleBusy(true)
    try {
      const result = await window.api.generateSupportBundle({})
      if (result.ok) {
        toast?.({ title: t('settings.page.bundleCreated'), description: result.path })
      } else {
        toast?.({
          title: t('settings.page.bundleFailed'),
          description: result.reason,
          variant: 'destructive',
        })
      }
    } catch (err) {
      toast?.({
        title: t('settings.page.bundleFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBundleBusy(false)
    }
  }, [t, toast])

  const description =
    tab === 'companies'
      ? t('companies.desc')
      : tab === 'einvoicing'
        ? t('einvoice.settings.pageDesc')
        : tab === 'email'
          ? t('mail.settings.pageDesc')
          : tab === 'localization'
            ? t('settings.page.desc.localization')
            : tab === 'docDesigner'
              ? t('settings.page.desc.docDesigner')
              : tab === 'numbering'
                ? t('settings.page.desc.numbering')
                : tab === 'regionTax'
                  ? t('settings.page.desc.regionTax')
                  : tab === 'modules'
                    ? t('settings.page.desc.modules')
                    : t('settings.page.desc.fxRates')

  return (
    <DisplayCurrencyProvider>
      <div
        className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6"
        data-testid="settings-page"
      >
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight">{t('nav.settings')}</h1>
            <p className="text-sm text-muted-foreground" data-testid="settings-description">
              {description}
            </p>
          </div>
          <nav className="flex flex-wrap gap-2" aria-label={t('settings.page.related')}>
            {isHomeAdmin && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => route?.navigate('backup')}
                data-testid="settings-link-backup"
              >
                <Database className="size-4" aria-hidden />
                {t('settings.page.linkBackup')}
              </Button>
            )}
            {isAdmin && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => route?.navigate('users')}
                  data-testid="settings-link-users"
                >
                  <Users className="size-4" aria-hidden />
                  {t('settings.page.linkUsers')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => route?.navigate('companyProfile')}
                  data-testid="settings-link-company"
                >
                  <Building2 className="size-4" aria-hidden />
                  {t('settings.page.linkCompany')}
                </Button>
                {isHomeAdmin && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void onGenerateBundle()}
                    disabled={bundleBusy}
                    data-testid="settings-support-bundle"
                  >
                    <LifeBuoy className="size-4" aria-hidden />
                    {t('settings.page.supportBundle')}
                  </Button>
                )}
              </>
            )}
          </nav>
        </header>

        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as SettingsTab)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex items-center justify-between pb-1">
            <TabsList data-testid="settings-tabs-list" className="h-auto flex-wrap">
              <TabsTrigger value="localization" data-testid="tab-localization">
                <span>{t('settings.tab.localization')}</span>
              </TabsTrigger>
              <TabsTrigger value="docDesigner" data-testid="tab-docDesigner">
                <span>{t('settings.tab.docDesigner')}</span>
              </TabsTrigger>
              <TabsTrigger value="numbering" data-testid="tab-numbering">
                <span>{t('settings.tab.numbering')}</span>
              </TabsTrigger>
              <TabsTrigger value="fxRates" data-testid="tab-fxRates">
                <span>{t('settings.tab.fxRates')}</span>
              </TabsTrigger>
              <TabsTrigger value="regionTax" data-testid="tab-regionTax">
                <span>{t('settings.tab.regionTax')}</span>
              </TabsTrigger>
              {isAdmin && (
                <>
                  <TabsTrigger value="einvoicing" data-testid="tab-einvoicing">
                    <span>{t('einvoice.settings.title')}</span>
                  </TabsTrigger>
                  <TabsTrigger value="email" data-testid="tab-email">
                    <span>{t('mail.settings.title')}</span>
                  </TabsTrigger>
                  <TabsTrigger value="modules" data-testid="tab-modules">
                    <span>{t('settings.tab.modules')}</span>
                  </TabsTrigger>
                  <TabsTrigger value="companies" data-testid="tab-companies">
                    <span>{t('companies.title')}</span>
                  </TabsTrigger>
                </>
              )}
            </TabsList>
          </div>

          <TabsContent
            value="localization"
            data-testid="tab-content-localization"
            className="flex-1"
          >
            <div className="grid gap-4">
              <LocalizationTab />
              <PrintingCard />
            </div>
          </TabsContent>
          <TabsContent value="docDesigner" data-testid="tab-content-docDesigner" className="flex-1">
            <InvoiceDesignerTab />
          </TabsContent>
          <TabsContent value="numbering" data-testid="tab-content-numbering" className="flex-1">
            <NumberingTab />
          </TabsContent>
          <TabsContent value="fxRates" data-testid="tab-content-fxRates" className="flex-1">
            <FxRatesTab />
          </TabsContent>
          <TabsContent value="regionTax" data-testid="tab-content-regionTax" className="flex-1">
            <RegionTaxTab isAdmin={isAdmin} />
          </TabsContent>
          {isAdmin && (
            <>
              <TabsContent
                value="einvoicing"
                data-testid="tab-content-einvoicing"
                className="flex-1"
              >
                <EinvoicingTab />
              </TabsContent>
              <TabsContent value="email" data-testid="tab-content-email" className="flex-1">
                <EmailSettingsTab />
              </TabsContent>
              <TabsContent value="companies" data-testid="tab-content-companies" className="flex-1">
                <CompaniesTab />
              </TabsContent>
            </>
          )}
          <TabsContent value="modules" data-testid="tab-content-modules" className="flex-1">
            <ModulesTab />
          </TabsContent>
        </Tabs>
      </div>
    </DisplayCurrencyProvider>
  )
}

// ── Localization tab ────────────────────────────────────────────────────

function LocalizationTab() {
  const t = useT()
  const { locale, setLocale, formatLocale, setFormatLocale } = useLocale()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [timezone, setTimezone] = useState<string>('')

  useEffect(() => {
    try {
      setTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone)
    } catch {
      setTimezone('')
    }
  }, [])

  const handleLocaleChange = useCallback(
    (next: string) => {
      if (!isLocale(next)) return
      setLocale(next)
      toast?.({ title: t('settings.saved') })
    },
    [setLocale, toast, t]
  )

  const handleFormatLocaleChange = useCallback(
    async (next: string) => {
      setFormatLocale(next)
      try {
        const res = await window.api.setSetting({ key: 'format.locale', value: next })
        if (res.ok) {
          toast?.({ title: t('settings.formatLocale.saved') })
        } else {
          toast?.({ title: t('settings.formatLocale'), variant: 'destructive' })
        }
      } catch {
        toast?.({ title: t('settings.formatLocale'), variant: 'destructive' })
      }
    },
    [setFormatLocale, toast, t]
  )

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('settings.tab.localization')}</CardTitle>
        <CardDescription>{t('settings.localeHint')}</CardDescription>
      </CardHeader>
      <CardContent className="divide-y">
        <SettingRow label={t('settings.locale')} htmlFor="locale-select-trigger">
          <Select value={locale} onValueChange={handleLocaleChange}>
            <SelectTrigger id="locale-select-trigger" data-testid="locale-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {UI_LOCALES.map((code) => (
                <SelectItem key={code} value={code} data-testid={`locale-option-${code}`}>
                  {LOCALE_NAMES[code]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          label={t('settings.formatLocale')}
          hint={t('settings.formatLocaleHint')}
          htmlFor="format-locale-select"
        >
          <Select value={formatLocale} onValueChange={(v) => void handleFormatLocaleChange(v)}>
            <SelectTrigger id="format-locale-select" data-testid="format-locale-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FORMAT_TAGS.map((tag) => (
                <SelectItem key={tag} value={tag}>
                  {tag}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow label={t('settings.formatPreview')} hint={t('settings.formatPreviewHint')}>
          <p className="text-sm tabular-nums" data-testid="format-preview">
            {f.date(new Date())} · {f.dateTime(new Date())} · {f.money('1500000.5')} ·{' '}
            {f.qty('1234.5')}
          </p>
        </SettingRow>
        <SettingRow label={t('settings.displayCurrency')} hint={t('settings.currencyHint')}>
          <p className="font-mono text-sm" data-testid="currency-value">
            {baseCurrency()}
          </p>
        </SettingRow>
        <SettingRow label={t('settings.timezone')} hint={t('settings.timezoneDetected')}>
          <p className="text-sm" data-testid="timezone-value">
            {timezone || t('settings.timezoneUndetected')}
          </p>
        </SettingRow>
      </CardContent>
    </Card>
  )
}

/**
 * One setting: what it is on the left, its value on the right. Values that
 * cannot be changed here are plain text, so they do not look like fields.
 */
function SettingRow({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string
  hint?: string
  htmlFor?: string
  children: ReactNode
}) {
  return (
    <div className="grid items-center gap-x-10 gap-y-2 py-4 first:pt-0 last:pb-0 md:grid-cols-[minmax(0,22rem)_minmax(0,24rem)]">
      <div>
        {htmlFor ? (
          <Label htmlFor={htmlFor}>{label}</Label>
        ) : (
          <p className="text-sm font-medium leading-none">{label}</p>
        )}
        {hint && <p className="mt-1.5 text-xs text-muted-foreground">{hint}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  )
}

// ── Numbering tab ──────────────────────────────────────────────────────

/** Numbering groups shown as filter pills; stock documents get their own group. */
type NumberingCategory = SequenceCategory | 'inventory'

const CATEGORY_TABS: ReadonlyArray<{ key: 'all' | NumberingCategory; labelKey: string }> = [
  { key: 'all', labelKey: 'settings.numbering.cat.all' },
  { key: 'sales', labelKey: 'settings.numbering.cat.sales' },
  { key: 'purchasing', labelKey: 'settings.numbering.cat.purchasing' },
  { key: 'inventory', labelKey: 'settings.numbering.cat.inventory' },
  { key: 'masters', labelKey: 'settings.numbering.cat.masters' },
  { key: 'accounting', labelKey: 'settings.numbering.cat.accounting' },
]

/** Category of a sequence type for the numbering filter. */
export function numberingCategory(type: SequenceType): NumberingCategory {
  if (type === 'stock_adjustment' || type === 'stock_transfer') return 'inventory'
  return SEQUENCE_META[type].category
}

const CATEGORY_LABEL_KEY: Record<NumberingCategory, string> = {
  sales: 'settings.numbering.cat.sales',
  purchasing: 'settings.numbering.cat.purchasing',
  inventory: 'settings.numbering.cat.inventory',
  masters: 'settings.numbering.cat.masters',
  accounting: 'settings.numbering.cat.accounting',
}

interface SequenceDraft {
  type: SequenceType
  pattern: string
  nextNumber: number
  resetPolicy: SequenceResetPolicy
}

function defaultDrafts(): Record<SequenceType, SequenceDraft> {
  const out = {} as Record<SequenceType, SequenceDraft>
  for (const type of SEQUENCE_TYPES) {
    out[type] = {
      type,
      pattern: DEFAULT_SEQUENCE_PATTERNS[type],
      nextNumber: 1,
      resetPolicy: DEFAULT_RESET_POLICY[type],
    }
  }
  return out
}

function NumberingTab() {
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  // Main (`sequences:list`) is the source of truth; defaults only render
  // until the first response arrives.
  const [sequences, setSequences] = useState<Record<SequenceType, SequenceDraft>>(defaultDrafts)
  const [selectedCategory, setSelectedCategory] = useState<'all' | NumberingCategory>('all')
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [isSavingAll, setIsSavingAll] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const loadFromMain = useCallback(async () => {
    try {
      const res = await window.api.listSequences()
      if (!res.ok) {
        setLoadError(t('settings.numbering.loadFailed'))
        return
      }
      setSequences((prev) => {
        const next = { ...prev }
        for (const row of res.sequences) {
          const type = row.type as SequenceType
          if (!(type in next)) continue
          next[type] = {
            type,
            pattern: row.pattern,
            nextNumber: row.nextNumber,
            resetPolicy: row.resetPolicy as SequenceResetPolicy,
          }
        }
        return next
      })
      setLoadError(null)
    } catch (err) {
      setLoadError(plainError(err))
    }
  }, [t])

  useEffect(() => {
    void loadFromMain()
  }, [loadFromMain])

  const patch = (type: SequenceType, change: Partial<SequenceDraft>) => {
    setSequences((prev) => ({ ...prev, [type]: { ...prev[type], ...change } }))
  }

  const handleReset = (type: SequenceType) => {
    patch(type, {
      pattern: DEFAULT_SEQUENCE_PATTERNS[type],
      nextNumber: 1,
      resetPolicy: DEFAULT_RESET_POLICY[type],
    })
  }

  /** Persist one sequence; returns an error message or null. */
  const persist = async (conf: SequenceDraft): Promise<string | null> => {
    const invalid = validateSequencePattern(conf.pattern)
    if (invalid) return invalid
    try {
      const res = (await window.api.updateSequence({
        type: conf.type,
        pattern: conf.pattern,
        nextNumber: conf.nextNumber,
        resetPolicy: conf.resetPolicy,
      })) as { ok: boolean; message?: string; reason?: string }
      if (!res.ok)
        return (res.message && plainError(res)) ?? res.reason ?? t('settings.numbering.saveFailed')
      return null
    } catch (err) {
      return plainError(err)
    }
  }

  const handleSaveItem = async (type: SequenceType) => {
    setSavingKey(type)
    try {
      const err = await persist(sequences[type])
      if (err) {
        toast?.({
          title: t('settings.numbering.saveFailed'),
          description: err,
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('settings.numbering.saved') })
      await loadFromMain()
    } finally {
      setSavingKey(null)
    }
  }

  const handleSaveAll = async () => {
    setIsSavingAll(true)
    try {
      const failures: string[] = []
      for (const conf of Object.values(sequences)) {
        const err = await persist(conf)
        if (err) failures.push(`${t(SEQUENCE_META[conf.type].labelKey)}: ${err}`)
      }
      if (failures.length > 0) {
        toast?.({
          title: t('settings.numbering.saveFailed'),
          description: failures.join('\n'),
          variant: 'destructive',
        })
      } else {
        toast?.({ title: t('settings.numbering.saved') })
      }
      await loadFromMain()
    } finally {
      setIsSavingAll(false)
    }
  }

  const sequenceEntries = Object.values(sequences).filter(
    (item) => selectedCategory === 'all' || numberingCategory(item.type) === selectedCategory
  )

  return (
    <div className="flex flex-col gap-4" data-testid="numbering-list">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-4">
          <div>
            <CardTitle>{t('settings.numbering.title')}</CardTitle>
            <CardDescription className="mt-1">{t('settings.numbering.desc')}</CardDescription>
            {loadError && (
              <p className="mt-1 text-xs text-destructive" data-testid="sequence-load-error">
                {loadError}
              </p>
            )}
          </div>
          <Button
            data-testid="sequence-save-all-btn"
            onClick={() => void handleSaveAll()}
            disabled={isSavingAll}
            className="flex items-center gap-2"
          >
            <Save className="size-4" />
            <span>{isSavingAll ? t('common.saving') : t('settings.numbering.save')}</span>
          </Button>
        </CardHeader>
        <CardContent>
          {/* Category filter pills */}
          <div className="flex flex-wrap gap-2">
            {CATEGORY_TABS.map((cat) => (
              <Button
                key={cat.key}
                variant={selectedCategory === cat.key ? 'default' : 'outline'}
                size="sm"
                onClick={() => setSelectedCategory(cat.key)}
                className="h-8 text-xs font-medium"
              >
                {t(cat.labelKey)}
              </Button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Grid of sequence cards */}
      <div className="grid gap-4 md:grid-cols-2">
        {sequenceEntries.map((item) => {
          const meta = SEQUENCE_META[item.type]
          const patternError = validateSequencePattern(item.pattern)
          const previewCode = patternError ? '–' : formatDocumentCode(item.pattern, item.nextNumber)
          return (
            <Card
              key={item.type}
              data-testid={`sequence-card-${item.type}`}
              className="flex flex-col justify-between border-border/80 shadow-xs"
            >
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <CardTitle className="text-base font-semibold">{t(meta.labelKey)}</CardTitle>
                      <Badge variant="secondary" className="text-[0.6875rem]">
                        {t(CATEGORY_LABEL_KEY[numberingCategory(item.type)])}
                      </Badge>
                    </div>
                    <CardDescription className="mt-1 text-xs">
                      {t(meta.descriptionKey)}
                    </CardDescription>
                  </div>
                </div>

                {/* Live Preview Bar */}
                <div className="mt-3 flex items-center justify-between rounded-lg border border-primary/20 bg-primary/5 px-3 py-2">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Eye className="size-3.5 text-primary" aria-hidden />
                    <span>{t('settings.numbering.preview')}:</span>
                  </div>
                  <span
                    data-testid={`sequence-preview-${item.type}`}
                    className="font-mono text-sm font-bold tracking-wide text-primary"
                  >
                    {previewCode}
                  </span>
                </div>
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor={`pattern-${item.type}`} className="text-xs font-medium">
                    {t('settings.numbering.pattern')}
                  </Label>
                  <Input
                    id={`pattern-${item.type}`}
                    data-testid={`sequence-pattern-${item.type}`}
                    value={item.pattern}
                    onChange={(e) => patch(item.type, { pattern: e.target.value })}
                    placeholder={DEFAULT_SEQUENCE_PATTERNS[item.type]}
                    aria-invalid={patternError ? true : undefined}
                    className="font-mono text-sm"
                  />
                  {patternError && (
                    <p
                      className="text-[0.6875rem] text-destructive"
                      data-testid={`sequence-pattern-error-${item.type}`}
                    >
                      {t('settings.numbering.patternInvalid')}
                    </p>
                  )}
                </div>

                {/* Quick variable tags */}
                <div className="space-y-1">
                  <span className="text-[0.6875rem] text-muted-foreground">
                    {t('settings.numbering.insertTag')}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {AVAILABLE_VARIABLES.map((v) => (
                      <button
                        key={v.tag}
                        type="button"
                        onClick={() => patch(item.type, { pattern: item.pattern + v.tag })}
                        title={t(v.labelKey)}
                        className="inline-flex items-center gap-1 rounded border border-input bg-muted/40 px-2 py-0.5 text-[0.6875rem] font-mono text-foreground/80 hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
                      >
                        <span>+</span>
                        <span>{v.tag}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-end gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor={`next-${item.type}`} className="text-xs font-medium">
                      {t('settings.numbering.nextNumber')}
                    </Label>
                    <Input
                      id={`next-${item.type}`}
                      type="number"
                      min={1}
                      data-testid={`sequence-next-${item.type}`}
                      value={item.nextNumber}
                      onChange={(e) =>
                        patch(item.type, {
                          nextNumber: Math.max(1, Number.parseInt(e.target.value, 10) || 1),
                        })
                      }
                      className="w-32 font-mono text-sm"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label
                      htmlFor={`sequence-reset-policy-${item.type}`}
                      className="text-xs font-medium"
                    >
                      {t('settings.numbering.resetPolicy')}
                    </Label>
                    <Select
                      value={item.resetPolicy}
                      onValueChange={(v) =>
                        patch(item.type, { resetPolicy: v as SequenceResetPolicy })
                      }
                    >
                      <SelectTrigger
                        id={`sequence-reset-policy-${item.type}`}
                        className="w-40"
                        data-testid={`sequence-reset-policy-${item.type}`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {RESET_POLICIES.map((p) => (
                          <SelectItem key={p} value={p}>
                            {t(`settings.numbering.reset.${p}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </CardContent>

              <CardContent className="flex items-center justify-between border-t pt-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleReset(item.type)}
                  className="h-8 text-xs text-muted-foreground hover:text-foreground"
                >
                  <RotateCcw className="mr-1.5 size-3.5" />
                  <span>{t('settings.numbering.reset')}</span>
                </Button>

                <Button
                  type="button"
                  size="sm"
                  data-testid={`sequence-save-${item.type}`}
                  disabled={savingKey === item.type || patternError !== null}
                  onClick={() => void handleSaveItem(item.type)}
                  className="h-8 text-xs"
                >
                  <Save className="mr-1.5 size-3.5" />
                  <span>{savingKey === item.type ? t('common.saving') : t('common.save')}</span>
                </Button>
              </CardContent>
            </Card>
          )
        })}
      </div>
    </div>
  )
}

// ── FX Rates tab ────────────────────────────────────────────────────────

/** Foreign currencies an admin can price against IDR (seeded currencies). */
const FOREIGN_CURRENCIES = ['USD'] as const

function FxRatesTab() {
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  const [rates, setRates] = useState<readonly FxRate[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const auth = useOptionalAuth()
  // Main enforces admin on fx:setRate; outside the auth shell (tests) show the form.
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  const [rateBase, setRateBase] = useState('USD')
  const [rateValue, setRateValue] = useState('')
  const [rateDate, setRateDate] = useState('')
  const [savingRate, setSavingRate] = useState(false)
  const f = useFormatters()

  const refreshTable = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.api.listFxRates({})
      const ratesList = Array.isArray(res) ? res : (res?.rates ?? [])
      setRates(ratesList)
    } catch {
      // Leave previous table on failure — the empty-state copy handles the first call.
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshTable()
  }, [refreshTable])

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const res = await window.api.refreshFxRates({})
      toast?.({
        title: t('settings.fx.refreshed', { rowsWritten: res.rowsWritten }),
      })
      await refreshTable()
    } catch (err) {
      toast?.({
        title: t('settings.fx.failed'),
        description: /fx_provider_not_configured/.test(String(err))
          ? t('settings.fx.noProvider')
          : plainError(err),
        variant: 'destructive',
      })
    } finally {
      setRefreshing(false)
    }
  }, [toast, t, refreshTable])

  const handleSetRate = useCallback(async () => {
    const rate = rateValue.trim()
    if (!/^\d{1,12}(\.\d{1,10})?$/.test(rate) || /^0+(\.0+)?$/.test(rate)) {
      toast?.({ title: t('settings.fx.invalidRate'), variant: 'destructive' })
      return
    }
    setSavingRate(true)
    try {
      const res = await window.api.setFxRate({
        base: rateBase,
        quote: baseCurrency(),
        rate,
        ...(rateDate ? { date: rateDate } : {}),
      })
      if (!res.ok) {
        toast?.({
          title: t('settings.fx.saveFailed'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('settings.fx.rateSaved', { base: rateBase, rate }) })
      setRateValue('')
      await refreshTable()
    } catch (err) {
      toast?.({
        title: t('settings.fx.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setSavingRate(false)
    }
  }, [rateBase, rateDate, rateValue, refreshTable, t, toast])

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('settings.tab.fxRates')}</CardTitle>
        <CardDescription>{t('settings.fx.desc')}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {isAdmin && (
          <div
            className="grid gap-3 rounded-md border p-3 sm:grid-cols-[120px_1fr_160px_auto] sm:items-end"
            data-testid="fx-set-rate-form"
          >
            <div className="space-y-1">
              <Label htmlFor="fx-set-rate-currency" className="text-xs">
                {t('settings.fx.currency')}
              </Label>
              <Select value={rateBase} onValueChange={setRateBase}>
                <SelectTrigger id="fx-set-rate-currency" data-testid="fx-set-rate-currency">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FOREIGN_CURRENCIES.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="fx-rate-value" className="text-xs">
                {t('settings.fx.rateLabel', { base: rateBase })}
              </Label>
              <Input
                id="fx-rate-value"
                inputMode="decimal"
                value={rateValue}
                onChange={(e) => setRateValue(e.target.value)}
                placeholder="16250"
                className="font-mono"
                data-testid="fx-set-rate-value"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="fx-rate-date" className="text-xs">
                {t('settings.fx.effectiveDate')}
              </Label>
              <Input
                id="fx-rate-date"
                type="date"
                value={rateDate}
                onChange={(e) => setRateDate(e.target.value)}
                data-testid="fx-set-rate-date"
              />
            </div>
            <Button
              type="button"
              disabled={savingRate}
              onClick={() => void handleSetRate()}
              data-testid="fx-set-rate-save"
            >
              <Save className="size-4" aria-hidden />
              {t('settings.fx.setRate')}
            </Button>
          </div>
        )}
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            className="w-fit"
            data-testid="fx-refresh-button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} aria-hidden />
            {refreshing ? t('settings.fx.refreshing') : t('settings.fx.refresh')}
          </Button>
        </div>

        {(rates ?? []).length === 0 && !loading ? (
          <p
            className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground"
            data-testid="fx-rates-empty"
          >
            {t('settings.fx.empty')}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-md border" data-testid="fx-rates-table-wrapper">
            <table className="w-full caption-bottom text-sm" data-testid="fx-rates-table">
              <thead>
                <tr className="border-b bg-muted/40 text-left">
                  <th className="h-10 px-3 font-medium">{t('settings.fx.base')}</th>
                  <th className="h-10 px-3 font-medium">{t('settings.fx.quote')}</th>
                  <th className="h-10 px-3 font-medium">{t('settings.fx.rate')}</th>
                  <th className="h-10 px-3 font-medium">{t('settings.fx.asOf')}</th>
                  <th className="h-10 px-3 font-medium">{t('settings.fx.source')}</th>
                </tr>
              </thead>
              <tbody>
                {(rates ?? []).map((r) => {
                  const formattedDate = r.asOfUtc ? f.dateTime(r.asOfUtc) || '–' : '–'
                  return (
                    <tr
                      key={r.id}
                      data-testid={`fx-rate-row-${r.id}`}
                      className="border-b last:border-b-0 hover:bg-muted/30 transition-colors"
                    >
                      <td className="px-3 py-2 font-mono font-medium text-primary">
                        {r.baseCurrency}
                      </td>
                      <td className="px-3 py-2 font-mono">{r.quoteCurrency}</td>
                      <td className="px-3 py-2 font-semibold tabular-nums">{f.amount(r.rate)}</td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{formattedDate}</td>
                      <td className="px-3 py-2 text-xs">
                        {r.source === 'manual' ? t('settings.fx.sourceManual') : (r.source ?? '–')}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
