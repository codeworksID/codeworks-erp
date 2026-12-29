/**
 * CompaniesTab — Settings → "Companies" (plan multi-company, D15).
 *
 * Lists the companies the user belongs to, renames the current one, and lets
 * an administrator of the main company create another. People are managed on
 * the Users page, for the company that is open.
 */
import { Badge } from '@renderer/components/ui/badge'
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
  DialogDescription,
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
import { companyErrorMessage, openCompany, STAYED, useCompanies } from '@renderer/state/Companies'
import type { CompanyItem } from '@shared/ipc-modules/companies'
import { countries, currencies, findCountry } from '@shared/reference'
import { ArrowRight, Building2, Plus, Save } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useState } from 'react'

const NAME_MAX = 120

const COUNTRY_OPTIONS = countries().map((c) => ({ value: c.code, label: `${c.code} · ${c.name}` }))
const CURRENCY_OPTIONS = currencies().map((c) => ({
  value: c.code,
  label: `${c.code} · ${c.name}`,
  description: c.symbol,
}))

export function CompaniesTab() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const { companies, current, isHomeAdmin, refresh } = useCompanies()
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const currentName = current?.name ?? ''

  useEffect(() => setName(currentName), [currentName])

  const fail = (code: string) =>
    toast?.({
      title: t('companies.err.title'),
      description: companyErrorMessage(t, code),
      variant: 'destructive',
    })

  const onRename = async (event: FormEvent) => {
    event.preventDefault()
    if (saving || name.trim() === '') return
    setSaving(true)
    try {
      const res = await window.api.call('companies:rename', { name: name.trim() })
      if (!res.ok) {
        fail(res.code)
        return
      }
      await refresh()
      toast?.({ title: t('companies.renamed') })
    } catch {
      fail('FAILED')
    } finally {
      setSaving(false)
    }
  }

  const onOpen = async (id: number) => {
    try {
      const refused = await openCompany(id)
      if (refused !== null && refused !== STAYED) fail(refused)
    } catch {
      fail('FAILED')
    }
  }

  return (
    <div className="grid gap-4" data-testid="companies-tab">
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-3 space-y-0">
          <CardTitle className="flex items-center gap-2 text-base">
            <Building2 className="size-4" aria-hidden />
            {t('companies.title')}
          </CardTitle>
          {isHomeAdmin && (
            <Button type="button" onClick={() => setCreating(true)} data-testid="company-new">
              <Plus className="size-4" aria-hidden />
              {t('companies.new')}
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <ul className="divide-y rounded-md border">
            {(companies ?? []).map((company) => (
              <CompanyRow key={company.id} company={company} onOpen={onOpen} />
            ))}
          </ul>
          {!isHomeAdmin && (
            <p className="mt-3 text-xs text-muted-foreground">{t('companies.newHint')}</p>
          )}
        </CardContent>
      </Card>

      {current && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('companies.renameTitle')}</CardTitle>
            <CardDescription>{t('companies.renameDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={onRename} className="flex max-w-xl items-end gap-3">
              <div className="grid flex-1 gap-1.5">
                <Label htmlFor="company-name">{t('companies.name')}</Label>
                <Input
                  id="company-name"
                  value={name}
                  maxLength={NAME_MAX}
                  onChange={(e) => setName(e.target.value)}
                  data-testid="company-rename-name"
                />
              </div>
              <Button
                type="submit"
                disabled={saving || name.trim() === '' || name.trim() === currentName}
                data-testid="company-rename-save"
              >
                <Save className="size-4" aria-hidden />
                {t('common.save')}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      <NewCompanyDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(company) => {
          setCreating(false)
          toast?.({
            title: t('companies.created', { name: company.name }),
            description: t('companies.createdHint'),
          })
          void refresh()
        }}
      />
    </div>
  )
}

function CompanyRow({
  company,
  onOpen,
}: {
  company: CompanyItem
  onOpen: (id: number) => Promise<void>
}) {
  const t = useT()
  return (
    <li
      className="flex items-center justify-between gap-3 px-4 py-3"
      data-testid={`company-row-${company.id}`}
    >
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{company.name}</p>
        <p className="text-xs text-muted-foreground">
          {company.available
            ? `${findCountry(company.country)?.name ?? company.country} · ${company.baseCurrency} · ${t(`companies.role.${company.role}`)}`
            : t('companies.unavailable')}
        </p>
      </div>
      {company.isCurrent ? (
        <Badge variant="secondary">{t('companies.current')}</Badge>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!company.available}
          onClick={() => void onOpen(company.id)}
          data-testid={`company-open-${company.id}`}
        >
          {t('companies.open')}
          <ArrowRight className="size-4" aria-hidden />
        </Button>
      )}
    </li>
  )
}

function NewCompanyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (company: CompanyItem) => void
}) {
  const t = useT()
  const { intlTag } = useLocale()
  const [name, setName] = useState('')
  const [country, setCountry] = useState('')
  const [currency, setCurrency] = useState('')
  const [timezone, setTimezone] = useState('')
  const [month, setMonth] = useState('1')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setCountry('')
    setCurrency('')
    setTimezone('')
    setMonth('1')
    setError(null)
  }, [open])

  const months = useMemo(() => {
    const format = new Intl.DateTimeFormat(intlTag, { month: 'long', timeZone: 'UTC' })
    return Array.from({ length: 12 }, (_, i) => ({
      value: String(i + 1),
      label: format.format(new Date(Date.UTC(2020, i, 1))),
    }))
  }, [intlTag])

  const onCountry = (code: string) => {
    setCountry(code)
    setCurrency(findCountry(code)?.currency ?? '')
    setTimezone(countryTimeZone(code))
  }

  const complete = name.trim() !== '' && country !== '' && currency !== '' && timezone.trim() !== ''

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !complete) return
    setBusy(true)
    setError(null)
    try {
      const res = await window.api.call('companies:create', {
        name: name.trim(),
        country,
        baseCurrency: currency,
        timezone: timezone.trim(),
        fiscalYearStartMonth: Number(month),
      })
      if (res.ok) onCreated(res.company)
      else setError(companyErrorMessage(t, res.code))
    } catch {
      setError(companyErrorMessage(t, 'FAILED'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg" data-testid="company-dialog">
        <DialogHeader>
          <DialogTitle>{t('companies.new')}</DialogTitle>
          <DialogDescription>{t('companies.newDesc')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="new-company-name">{t('companies.name')}</Label>
            <Input
              id="new-company-name"
              value={name}
              maxLength={NAME_MAX}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              data-testid="new-company-name"
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="new-company-country">{t('setup.region.country')}</Label>
              <Combobox
                id="new-company-country"
                testId="new-company-country"
                options={COUNTRY_OPTIONS}
                value={country}
                onChange={onCountry}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="new-company-currency">{t('setup.region.currency')}</Label>
              <Combobox
                id="new-company-currency"
                testId="new-company-currency"
                options={CURRENCY_OPTIONS}
                value={currency}
                onChange={setCurrency}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="new-company-timezone">{t('setup.region.timezone')}</Label>
              <Input
                id="new-company-timezone"
                value={timezone}
                maxLength={64}
                onChange={(e) => setTimezone(e.target.value)}
                data-testid="new-company-timezone"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="new-company-month">{t('settings.region.fiscalYearStart')}</Label>
              <Select value={month} onValueChange={setMonth}>
                <SelectTrigger id="new-company-month" data-testid="new-company-month">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {months.map((m) => (
                    <SelectItem key={m.value} value={m.value}>
                      {m.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive" data-testid="new-company-error">
              {error}
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy || !complete} data-testid="new-company-save">
              {busy ? t('companies.creating') : t('companies.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
