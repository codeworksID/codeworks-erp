/**
 * Fixed assets (module `assets`): the register with book values,
 * registering an asset, the monthly depreciation run, and an asset's
 * schedule with sell / scrap.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { MonthInput } from '@renderer/components/ui/month-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { useRegion } from '@renderer/state/Region'
import type { DepreciationRowInfo, FixedAssetInfo } from '@shared/ipc-modules/assets'
import type { CashAccountInfo } from '@shared/ipc-modules/bank'
import { zonedClock } from '@shared/zoned-time'
import { Building2, CalendarClock, Plus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

const NO_FUNDING = '__none__'

/**
 * 'YYYY-MM-DD' → noon of that day in the company's time zone: the core reads
 * the depreciation month in that zone, whatever zone this computer is in.
 */
function dayToUtc(day: string, timezone: string): number {
  return zonedClock(timezone).toUtc(day, '12:00')
}

function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function lastMonth(): string {
  const d = new Date()
  d.setDate(1)
  d.setMonth(d.getMonth() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function AssetsPage() {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const auth = useOptionalAuth()
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  const [assets, setAssets] = useState<FixedAssetInfo[]>([])
  const [cashAccounts, setCashAccounts] = useState<CashAccountInfo[]>([])
  const [creating, setCreating] = useState(false)
  const [through, setThrough] = useState(lastMonth())
  const [openId, setOpenId] = useState<string | null>(null)

  const fail = useCallback(
    (message: string) =>
      toast?.({ title: t('assets.failed'), description: message, variant: 'destructive' }),
    [t, toast]
  )

  const load = useCallback(async () => {
    const res = await window.api.call('assets:list', {})
    if (res.ok) setAssets(res.assets)
    else fail(plainError(res))
  }, [fail])

  useEffect(() => {
    void load()
    void window.api.call('cashAccounts:list', {}).then((r) => r.ok && setCashAccounts(r.accounts))
  }, [load])

  async function runDepreciation() {
    const res = await window.api.call('assets:runDepreciation', { through })
    if (!res.ok) {
      fail(res.code === 'PERIOD_CLOSED' ? t('assets.periodClosed') : plainError(res))
      return
    }
    toast?.({ title: t('assets.ran', { posted: res.posted, assets: res.assets }) })
    await load()
  }

  const total = (key: 'cost' | 'accumulated' | 'bookValue') =>
    assets.reduce((s, a) => s + Number(a[key]), 0).toFixed(2)

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6" data-testid="assets-page">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('nav.assets')}</h1>
          <p className="text-sm text-muted-foreground">{t('assets.desc')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && (
            <>
              <MonthInput
                value={through}
                onValueChange={setThrough}
                className="w-40"
                aria-label={t('assets.through')}
                data-testid="assets-through"
              />
              <Button
                variant="outline"
                onClick={() => void runDepreciation()}
                data-testid="assets-run"
              >
                <CalendarClock className="size-4" aria-hidden />
                {t('assets.run')}
              </Button>
            </>
          )}
          <Button onClick={() => setCreating(true)} data-testid="assets-new">
            <Plus className="size-4" aria-hidden />
            {t('assets.new')}
          </Button>
        </div>
      </header>

      <div className="min-h-48 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm" data-testid="assets-table">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('assets.col.code')}</th>
              <th className="px-3 py-2">{t('assets.col.name')}</th>
              <th className="px-3 py-2">{t('assets.col.acquired')}</th>
              <th className="px-3 py-2 text-right">{t('assets.col.cost')}</th>
              <th className="px-3 py-2 text-right">{t('assets.col.accumulated')}</th>
              <th className="px-3 py-2 text-right">{t('assets.col.bookValue')}</th>
              <th className="px-3 py-2">{t('assets.col.through')}</th>
            </tr>
          </thead>
          <tbody>
            {assets.length === 0 && (
              <TableEmptyRow
                colSpan={7}
                icon={Building2}
                title={t('assets.empty')}
                hint={t('assets.emptyHint')}
                actionLabel={t('assets.new')}
                onAction={() => setCreating(true)}
                testId="assets-empty"
              />
            )}
            {assets.map((a) => (
              <tr
                key={a.id}
                className="cursor-pointer border-t hover:bg-muted/50"
                onClick={() => setOpenId(a.id)}
                data-testid={`assets-row-${a.code}`}
              >
                <td className="px-3 py-2 font-mono">{a.code}</td>
                <td className="px-3 py-2">
                  {a.name}
                  {a.status === 'disposed' && (
                    <span className="ml-2 text-xs text-muted-foreground">
                      ({t('assets.disposed')})
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">{f.date(a.acquiredAt)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(a.cost)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(a.accumulated)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(a.bookValue)}</td>
                <td className="px-3 py-2">{a.depreciatedThrough ?? '–'}</td>
              </tr>
            ))}
          </tbody>
          {assets.length > 0 && (
            <tfoot className="border-t font-medium">
              <tr>
                <td className="px-3 py-2" colSpan={3}>
                  {t('assets.total')}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(total('cost'))}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {f.amount(total('accumulated'))}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {f.amount(total('bookValue'))}
                </td>
                <td />
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <NewAssetDialog
        open={creating}
        cashAccounts={cashAccounts}
        onClose={() => setCreating(false)}
        onSaved={async () => {
          setCreating(false)
          await load()
        }}
        onError={fail}
      />
      <AssetDialog
        id={openId}
        isAdmin={isAdmin}
        cashAccounts={cashAccounts}
        onClose={() => setOpenId(null)}
        onChanged={load}
        onError={fail}
      />
    </div>
  )
}

function NewAssetDialog(props: {
  open: boolean
  cashAccounts: CashAccountInfo[]
  onClose: () => void
  onSaved: () => Promise<void>
  onError: (m: string) => void
}) {
  const t = useT()
  const { timezone } = useRegion()
  const [name, setName] = useState('')
  const [category, setCategory] = useState('')
  const [acquired, setAcquired] = useState(today())
  const [cost, setCost] = useState('')
  const [salvage, setSalvage] = useState('')
  const [life, setLife] = useState('48')
  const [funding, setFunding] = useState(NO_FUNDING)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!props.open) return
    setName('')
    setCategory('')
    setAcquired(today())
    setCost('')
    setSalvage('')
    setLife('48')
    setFunding(NO_FUNDING)
    setError(null)
  }, [props.open])

  async function save() {
    const months = Number(life)
    if (!name.trim() || !cost || !Number.isInteger(months) || months < 1) {
      setError(t('assets.form.invalid'))
      return
    }
    const res = await window.api.call('assets:create', {
      name: name.trim(),
      category: category.trim() || null,
      acquiredAt: dayToUtc(acquired, timezone),
      cost,
      ...(salvage ? { salvageValue: salvage } : {}),
      usefulLifeMonths: months,
      fundingAccountCode: funding === NO_FUNDING ? null : funding,
    })
    if (!res.ok) {
      setError(res.code === 'PERIOD_CLOSED' ? t('assets.periodClosed') : plainError(res))
      return
    }
    await props.onSaved()
  }

  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('assets.new')}</DialogTitle>
          <DialogDescription>{t('assets.form.desc')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('assets.col.name')} required className="sm:col-span-2">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="asset-name"
            />
          </Field>
          <Field label={t('assets.form.category')}>
            <Input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder={t('assets.form.categoryPh')}
            />
          </Field>
          <Field label={t('assets.col.acquired')}>
            <Input
              type="date"
              value={acquired}
              onChange={(e) => setAcquired(e.target.value)}
              data-testid="asset-acquired"
            />
          </Field>
          <Field label={t('assets.col.cost')} required>
            <MoneyInput value={cost} onChange={setCost} currency="base" data-testid="asset-cost" />
          </Field>
          <Field label={t('assets.form.salvage')} hint={t('assets.form.salvageHint')}>
            <MoneyInput value={salvage} onChange={setSalvage} currency="base" />
          </Field>
          <Field label={t('assets.form.life')} hint={t('assets.form.lifeHint')}>
            <Input
              value={life}
              onChange={(e) => setLife(e.target.value.replace(/\D/g, ''))}
              inputMode="numeric"
              data-testid="asset-life"
            />
          </Field>
          <Field label={t('assets.form.funding')} hint={t('assets.form.fundingHint')}>
            {(p) => (
              <Select value={funding} onValueChange={setFunding}>
                <SelectTrigger id={p.id} data-testid="asset-funding">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_FUNDING}>{t('assets.form.fundingNone')}</SelectItem>
                  {props.cashAccounts.map((a) => (
                    <SelectItem key={a.code} value={a.code}>
                      {a.code} · {accountName(a.code, a.name)}
                    </SelectItem>
                  ))}
                  <SelectItem value="3100">{t('assets.form.fundingCapital')}</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          {error && (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void save()} data-testid="asset-save">
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function AssetDialog(props: {
  id: string | null
  isAdmin: boolean
  cashAccounts: CashAccountInfo[]
  onClose: () => void
  onChanged: () => Promise<void>
  onError: (m: string) => void
}) {
  const t = useT()
  const { timezone } = useRegion()
  const f = useFormatters()
  const [asset, setAsset] = useState<(FixedAssetInfo & { schedule: DepreciationRowInfo[] }) | null>(
    null
  )
  const [disposing, setDisposing] = useState(false)
  const [date, setDate] = useState(today())
  const [proceeds, setProceeds] = useState('')
  const [cash, setCash] = useState('1110')
  const { id, onError } = props

  const load = useCallback(async () => {
    if (!id) return
    const res = await window.api.call('assets:get', { id })
    if (res.ok) setAsset(res.asset)
    else onError(plainError(res))
  }, [id, onError])

  useEffect(() => {
    setAsset(null)
    setDisposing(false)
    setProceeds('')
    setDate(today())
    void load()
  }, [load])

  async function dispose() {
    if (!asset) return
    const res = await window.api.call('assets:dispose', {
      id: asset.id,
      disposedAt: dayToUtc(date, timezone),
      proceeds: proceeds || '0',
      cashAccountCode: Number(proceeds || '0') > 0 ? cash : null,
    })
    if (!res.ok) {
      props.onError(res.code === 'PERIOD_CLOSED' ? t('assets.periodClosed') : plainError(res))
      return
    }
    setDisposing(false)
    await load()
    await props.onChanged()
  }

  return (
    <Dialog open={id !== null} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent
        formKey={asset?.status ?? ''}
        className="flex max-h-[90vh] flex-col sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>{asset ? `${asset.code} · ${asset.name}` : '…'}</DialogTitle>
          <DialogDescription>
            {asset &&
              t('assets.detail.desc', {
                monthly: f.amount(asset.monthlyAmount),
                months: asset.usefulLifeMonths,
              })}
          </DialogDescription>
        </DialogHeader>
        {asset && (
          <div className="-mx-6 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6">
            <dl className="grid grid-cols-3 gap-2 text-sm">
              <div>
                <dt className="text-xs text-muted-foreground">{t('assets.col.cost')}</dt>
                <dd className="tabular-nums">{f.amount(asset.cost)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('assets.col.accumulated')}</dt>
                <dd className="tabular-nums">{f.amount(asset.accumulated)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('assets.col.bookValue')}</dt>
                <dd className="tabular-nums font-medium">{f.amount(asset.bookValue)}</dd>
              </div>
            </dl>
            <table className="w-full text-sm" data-testid="asset-schedule">
              <tbody>
                {asset.schedule.length === 0 && (
                  <tr>
                    <td className="py-2 text-muted-foreground">{t('assets.detail.none')}</td>
                  </tr>
                )}
                {asset.schedule.map((r) => (
                  <tr key={r.period} className="border-t">
                    <td className="py-1.5">{r.period}</td>
                    <td className="py-1.5 text-right tabular-nums">{f.amount(r.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {asset.status === 'disposed' && (
              <p className="text-sm text-muted-foreground">
                {t('assets.detail.disposedOn', {
                  date: asset.disposedAt ? f.date(asset.disposedAt) : '',
                  proceeds: f.amount(asset.disposalProceeds ?? '0'),
                })}
              </p>
            )}
            {disposing && (
              <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
                <Field label={t('assets.dispose.date')}>
                  <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                </Field>
                <Field label={t('assets.dispose.proceeds')} hint={t('assets.dispose.proceedsHint')}>
                  <MoneyInput
                    value={proceeds}
                    onChange={setProceeds}
                    currency="base"
                    data-testid="asset-proceeds"
                  />
                </Field>
                {Number(proceeds || '0') > 0 && (
                  <Field label={t('assets.dispose.into')} className="sm:col-span-2">
                    {(p) => (
                      <Select value={cash} onValueChange={setCash}>
                        <SelectTrigger id={p.id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {props.cashAccounts.map((a) => (
                            <SelectItem key={a.code} value={a.code}>
                              {a.code} · {accountName(a.code, a.name)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                )}
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('common.close')}
          </Button>
          {asset?.status === 'active' &&
            props.isAdmin &&
            (disposing ? (
              <Button
                variant="destructive"
                onClick={() => void dispose()}
                data-testid="asset-dispose-confirm"
              >
                {t('assets.dispose.confirm')}
              </Button>
            ) : (
              <Button
                variant="outline"
                onClick={() => setDisposing(true)}
                data-testid="asset-dispose"
              >
                {t('assets.dispose')}
              </Button>
            ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
