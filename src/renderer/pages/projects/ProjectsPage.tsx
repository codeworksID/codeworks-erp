/**
 * Projects, for two modules:
 *   - `ProjectsPage` (Projects module): services projects — team & rates,
 *     timesheets, billing by time / milestone / retainer, PPh 23.
 *   - `ConstructionPage` (Construction module): RAB vs actual, change
 *     orders, down payment + termin + retention, materials, PPh 4(2).
 * Both: a list, a new-project form, and a project page with tabs.
 */

import { Button } from '@renderer/components/ui/button'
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
import { MoneyInput } from '@renderer/components/ui/money-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { useSalesTaxRates } from '@renderer/lib/salesTaxRates'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { useRegion } from '@renderer/state/Region'
import type { ProjectSummaryInfo } from '@shared/ipc-modules/projects'
import { ArrowLeft, FolderKanban, HardHat, Plus, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import {
  BudgetTab,
  ChangeOrdersTab,
  ConstructionBillingTab,
  type ConstructionData,
} from './constructionTabs'
import { type Act, CostsTab, type Detail, DocumentsTab, Progress, TasksTab, Tile } from './parts'
import { ServicesBillingTab, type ServicesData, TeamTab, TimesheetTab } from './servicesTabs'

type Kind = 'services' | 'construction'

export function ProjectsPage() {
  return <ProjectsScreen kind="services" />
}

export function ConstructionPage() {
  return <ProjectsScreen kind="construction" />
}

function useFail() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  return useCallback(
    (message: string) =>
      toast?.({ title: t('projects.failed'), description: message, variant: 'destructive' }),
    [t, toast]
  )
}

function ProjectsScreen({ kind }: { kind: Kind }) {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const [projects, setProjects] = useState<ProjectSummaryInfo[]>([])
  const [creating, setCreating] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const k = kind === 'construction' ? 'construction' : 'services'

  const load = useCallback(async () => {
    const res = await window.api.call('projects:list', { kind })
    if (res.ok) setProjects(res.projects)
    else fail(plainError(res))
  }, [fail, kind])

  useEffect(() => {
    void load()
  }, [load])

  if (openId) {
    return <ProjectView id={openId} onBack={() => setOpenId(null)} onChanged={load} />
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6" data-testid={`${k}-page`}>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t(`projects.${k}.title`)}</h1>
          <p className="text-sm text-muted-foreground">{t(`projects.${k}.desc`)}</p>
        </div>
        <Button onClick={() => setCreating(true)} data-testid="projects-new">
          <Plus className="size-4" aria-hidden />
          {t('projects.new')}
        </Button>
      </header>
      <div className="min-h-48 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm" data-testid="projects-table">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('projects.col.code')}</th>
              <th className="px-3 py-2">{t('projects.col.name')}</th>
              <th className="px-3 py-2">{t('projects.col.customer')}</th>
              <th className="px-3 py-2 text-right">{t('projects.col.contract')}</th>
              <th className="w-40 px-3 py-2">{t('projects.col.billed')}</th>
              <th className="px-3 py-2 text-right">{t('projects.col.profit')}</th>
              <th className="px-3 py-2">{t('projects.col.status')}</th>
            </tr>
          </thead>
          <tbody>
            {projects.length === 0 && (
              <TableEmptyRow
                colSpan={7}
                icon={kind === 'construction' ? HardHat : FolderKanban}
                title={t('projects.empty')}
                hint={t(`projects.${k}.emptyHint`)}
                actionLabel={t('projects.new')}
                onAction={() => setCreating(true)}
                testId="projects-empty"
              />
            )}
            {projects.map((p) => (
              <tr
                key={p.id}
                className="cursor-pointer border-t hover:bg-muted/50"
                onClick={() => setOpenId(p.id)}
                data-testid={`projects-row-${p.code}`}
              >
                <td className="px-3 py-2 font-mono">{p.code}</td>
                <td className="px-3 py-2">
                  {p.name}
                  {p.kind === 'services' && (
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t(`projects.billingType.${p.billingType}`)}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">{p.customerName}</td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(p.contractTotal)}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Progress pct={Number(p.billedPct)} />
                    <span className="w-12 text-right text-xs tabular-nums">{p.billedPct}%</span>
                  </div>
                </td>
                <td
                  className={cn(
                    'px-3 py-2 text-right tabular-nums',
                    Number(p.profit) < 0 && 'text-destructive'
                  )}
                >
                  {f.amount(p.profit)}
                </td>
                <td className="px-3 py-2">{t(`projects.status.${p.status}`)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ProjectForm
        kind={kind}
        project={null}
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={async (id) => {
          setCreating(false)
          await load()
          if (id) setOpenId(id)
        }}
      />
    </div>
  )
}

// ── New / edit ───────────────────────────────────────────────────────────

function ProjectForm(props: {
  kind: Kind
  project: ProjectSummaryInfo | null
  open: boolean
  onClose: () => void
  onSaved: (id: string | null) => Promise<void>
}) {
  const t = useT()
  const { kind, project } = props
  const construction = kind === 'construction'
  const isId = useRegion().country === 'ID'
  const tax = useSalesTaxRates()
  const defaultTaxRate = tax.defaultRate
  const [customers, setCustomers] = useState<Array<{ value: string; label: string }>>([])
  const [v, setV] = useState({
    name: '',
    customerId: '',
    contractValue: '',
    retentionPct: '',
    taxRate: '0',
    billingType: 'fixed' as 'fixed' | 'time' | 'retainer',
    retainerAmount: '',
    downPaymentPct: '',
    withholdingRate: '',
  })
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!props.open) return
    setError(null)
    setV(
      project
        ? {
            name: project.name,
            customerId: project.customerId,
            contractValue: project.contractValue,
            retentionPct: project.retentionPct,
            taxRate: String(Number(project.taxRate)),
            billingType: project.billingType,
            retainerAmount: project.retainerAmount,
            downPaymentPct: project.downPaymentPct,
            withholdingRate: project.withholdingRate,
          }
        : {
            name: '',
            customerId: '',
            contractValue: '',
            retentionPct: construction ? '5' : '0',
            taxRate: defaultTaxRate,
            billingType: 'fixed',
            retainerAmount: '',
            downPaymentPct: construction ? '20' : '0',
            withholdingRate: isId ? (construction ? '2.65' : '2') : '0',
          }
    )
    if (!project) {
      void window.api.listCustomers({}).then((r) => {
        if (r.ok)
          setCustomers(r.customers.map((c) => ({ value: c.id, label: `${c.name} (${c.code})` })))
      })
    }
  }, [props.open, project, construction, defaultTaxRate, isId])

  const pct = (s: string) => s.replace(/[^\d.]/g, '')
  const set = <K extends keyof typeof v>(k: K, val: (typeof v)[K]) => setV({ ...v, [k]: val })
  const needsContract = construction || v.billingType === 'fixed'

  async function save() {
    if (!v.name.trim() || (!project && !v.customerId) || (needsContract && !v.contractValue)) {
      setError(t('projects.form.invalid'))
      return
    }
    const fields = {
      name: v.name.trim(),
      contractValue: v.contractValue || '0',
      retentionPct: v.retentionPct || '0',
      taxRate: v.taxRate,
      withholdingRate: v.withholdingRate || '0',
      ...(construction
        ? { downPaymentPct: v.downPaymentPct || '0' }
        : { billingType: v.billingType, retainerAmount: v.retainerAmount || '0' }),
    }
    const res = project
      ? await window.api.call('projects:update', { id: project.id, ...fields })
      : await window.api.call('projects:create', { ...fields, kind, customerId: v.customerId })
    if (!res.ok) {
      setError(plainError(res))
      return
    }
    await props.onSaved(project ? null : res.project.id)
  }

  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{project ? t('projects.edit') : t('projects.new')}</DialogTitle>
          <DialogDescription>
            {t(construction ? 'projects.form.descConstruction' : 'projects.form.descServices')}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('projects.col.name')} required className="sm:col-span-2">
            <Input
              value={v.name}
              onChange={(e) => set('name', e.target.value)}
              data-testid="project-name"
            />
          </Field>
          {!project && (
            <Field label={t('projects.col.customer')} required className="sm:col-span-2">
              <Combobox
                options={customers}
                value={v.customerId}
                onChange={(id) => set('customerId', id)}
                placeholder={t('projects.form.pickCustomer')}
              />
            </Field>
          )}
          {!construction && (
            <Field label={t('projects.form.billingType')} className="sm:col-span-2">
              {(fp) => (
                <Select
                  value={v.billingType}
                  onValueChange={(x) => set('billingType', x as typeof v.billingType)}
                >
                  <SelectTrigger id={fp.id} data-testid="project-billing-type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['fixed', 'time', 'retainer'] as const).map((b) => (
                      <SelectItem key={b} value={b}>
                        {t(`projects.billingType.${b}`)}: {t(`projects.billingType.${b}.hint`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field
            label={construction ? t('projects.col.contract') : t('projects.form.contractServices')}
            required={needsContract}
            hint={!construction && !needsContract ? t('projects.form.contractOptional') : undefined}
          >
            <MoneyInput
              value={v.contractValue}
              onChange={(x) => set('contractValue', x)}
              currency="base"
              data-testid="project-contract"
            />
          </Field>
          {!construction && v.billingType === 'retainer' && (
            <Field label={t('projects.form.retainer')} required>
              <MoneyInput
                value={v.retainerAmount}
                onChange={(x) => set('retainerAmount', x)}
                currency="base"
              />
            </Field>
          )}
          {construction && (
            <Field label={t('projects.form.dp')} hint={t('projects.form.dpHint')}>
              <Input
                value={v.downPaymentPct}
                onChange={(e) => set('downPaymentPct', pct(e.target.value))}
                inputMode="decimal"
              />
            </Field>
          )}
          <Field label={t('projects.form.retention')} hint={t('projects.form.retentionHint')}>
            <Input
              value={v.retentionPct}
              onChange={(e) => set('retentionPct', pct(e.target.value))}
              inputMode="decimal"
              data-testid="project-retention"
            />
          </Field>
          <Field label={t('projects.form.tax')}>
            {(fp) => (
              <Select value={v.taxRate} onValueChange={(x) => set('taxRate', x)}>
                <SelectTrigger id={fp.id}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([...tax.rates, ...(v.taxRate === '0' ? [] : [v.taxRate])])].map(
                    (r) => (
                      <SelectItem key={r} value={r}>
                        {tax.label} {r}%
                      </SelectItem>
                    )
                  )}
                  <SelectItem value="0">{t('projects.form.noTax')}</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field
            label={t(construction ? 'projects.form.pph42' : 'projects.form.pph23')}
            hint={t(construction ? 'projects.form.pph42Hint' : 'projects.form.pph23Hint')}
          >
            <Input
              value={v.withholdingRate}
              onChange={(e) => set('withholdingRate', pct(e.target.value))}
              inputMode="decimal"
            />
          </Field>
          {error && <p className="text-sm text-destructive sm:col-span-2">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void save()} data-testid="project-save">
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Project page ─────────────────────────────────────────────────────────

function ProjectView(props: { id: string; onBack: () => void; onChanged: () => Promise<void> }) {
  const t = useT()
  const f = useFormatters()
  const fail = useFail()
  const [p, setP] = useState<Detail | null>(null)
  const [svc, setSvc] = useState<ServicesData | null>(null)
  const [con, setCon] = useState<ConstructionData | null>(null)
  const [editing, setEditing] = useState(false)
  const { id, onChanged } = props

  const load = useCallback(async () => {
    const res = await window.api.call('projects:get', { id })
    if (!res.ok) {
      fail(plainError(res))
      return
    }
    setP(res.project)
    if (res.project.kind === 'services') {
      const s = await window.api.call('services:get', { projectId: id })
      if (s.ok) setSvc({ members: s.members, time: s.time, unbilled: s.unbilled })
    } else {
      const c = await window.api.call('construction:get', { projectId: id })
      if (c.ok)
        setCon({ budgetLines: c.budgetLines, budget: c.budget, changeOrders: c.changeOrders })
    }
  }, [id, fail])

  useEffect(() => {
    void load()
  }, [load])

  const act: Act = useCallback(
    async (promise) => {
      const res = await promise
      if (!res.ok) fail(plainError(res))
      await load()
      await onChanged()
      return res.ok
    },
    [fail, load, onChanged]
  )

  if (!p) return <div className="p-6 text-sm text-muted-foreground">…</div>
  const construction = p.kind === 'construction'
  const profitTone = Number(p.profit) < 0 ? 'bad' : 'good'

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6"
      data-testid="project-detail"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <Button
            aria-label={t('common.back')}
            variant="ghost"
            size="icon"
            onClick={props.onBack}
            title={t('common.back')}
          >
            <ArrowLeft className="size-5" aria-hidden />
          </Button>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              <span className="font-mono text-muted-foreground">{p.code}</span> {p.name}
            </h1>
            <p className="text-sm text-muted-foreground">
              {p.customerName}
              {!construction && ` · ${t(`projects.billingType.${p.billingType}`)}`}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Select
            value={p.status}
            onValueChange={(s) =>
              void act(
                window.api.call('projects:update', { id: p.id, status: s as Detail['status'] })
              )
            }
          >
            <SelectTrigger
              aria-label={t('commerce.status')}
              className="w-40"
              data-testid="project-status"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(['active', 'completed', 'cancelled'] as const).map((s) => (
                <SelectItem key={s} value={s}>
                  {t(`projects.status.${s}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={() => setEditing(true)}>
            <Settings2 className="size-4" aria-hidden />
            {t('projects.edit')}
          </Button>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile
          label={t('projects.col.contract')}
          value={f.amount(p.contractTotal)}
          sub={
            Number(p.changeOrdersTotal) !== 0
              ? t('projects.tile.withCo', { amount: f.amount(p.changeOrdersTotal) })
              : undefined
          }
        />
        <Tile
          label={t('projects.col.billed')}
          value={`${p.billedPct}%`}
          sub={f.amount(p.billedGross)}
        />
        <Tile label={t('projects.revenue')} value={f.amount(p.revenue)} />
        <Tile
          label={t('projects.costs')}
          value={f.amount(String(Number(p.costs) + Number(p.labourCost)))}
          sub={
            Number(p.labourCost) > 0
              ? t('projects.tile.labour', { amount: f.amount(p.labourCost) })
              : construction && Number(p.budgetTotal) > 0
                ? t('projects.tile.budget', { amount: f.amount(p.budgetTotal) })
                : undefined
          }
        />
        <Tile label={t('projects.col.profit')} value={f.amount(p.profit)} tone={profitTone} />
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
        {Number(p.retentionHeld) > 0 && (
          <span>
            {t('projects.retentionHeld')}: {f.amount(p.retentionHeld)}
          </span>
        )}
        {Number(p.downPaymentOutstanding) > 0 && (
          <span>
            {t('projects.dp.left')}: {f.amount(p.downPaymentOutstanding)}
          </span>
        )}
        {p.tasksTotal > 0 && (
          <span>{t('projects.tile.tasks', { done: p.tasksDone, total: p.tasksTotal })}</span>
        )}
      </div>

      <Tabs defaultValue={construction ? 'budget' : 'time'} className="flex min-h-0 flex-col">
        <TabsList>
          {construction ? (
            <>
              <TabsTrigger value="budget" data-testid="tab-budget">
                {t('projects.tab.budget')}
              </TabsTrigger>
              <TabsTrigger value="co" data-testid="tab-co">
                {t('projects.tab.changeOrders')}
              </TabsTrigger>
              <TabsTrigger value="costs" data-testid="tab-costs">
                {t('projects.tab.materials')}
              </TabsTrigger>
              <TabsTrigger value="billing" data-testid="tab-billing">
                {t('projects.tab.termin')}
              </TabsTrigger>
            </>
          ) : (
            <>
              <TabsTrigger value="time" data-testid="tab-time">
                {t('projects.tab.time')}
              </TabsTrigger>
              <TabsTrigger value="team" data-testid="tab-team">
                {t('projects.tab.team')}
              </TabsTrigger>
              <TabsTrigger value="billing" data-testid="tab-billing">
                {t('projects.tab.billing')}
              </TabsTrigger>
              <TabsTrigger value="costs" data-testid="tab-costs">
                {t('projects.tab.expenses')}
              </TabsTrigger>
            </>
          )}
          <TabsTrigger value="tasks" data-testid="tab-tasks">
            {t('projects.tab.tasks')}
          </TabsTrigger>
          <TabsTrigger value="docs" data-testid="tab-docs">
            {t('projects.tab.documents')}
          </TabsTrigger>
        </TabsList>
        <div className="mt-4">
          {construction && con && (
            <>
              <TabsContent value="budget">
                <BudgetTab p={p} c={con} act={act} />
              </TabsContent>
              <TabsContent value="co">
                <ChangeOrdersTab p={p} c={con} act={act} />
              </TabsContent>
              <TabsContent value="billing">
                <ConstructionBillingTab p={p} act={act} />
              </TabsContent>
            </>
          )}
          {!construction && svc && (
            <>
              <TabsContent value="time">
                <TimesheetTab p={p} s={svc} act={act} />
              </TabsContent>
              <TabsContent value="team">
                <TeamTab p={p} s={svc} act={act} />
              </TabsContent>
              <TabsContent value="billing">
                <ServicesBillingTab p={p} s={svc} act={act} />
              </TabsContent>
            </>
          )}
          <TabsContent value="costs">
            <CostsTab p={p} act={act} allowRebill={!construction} />
          </TabsContent>
          <TabsContent value="tasks">
            <TasksTab p={p} act={act} />
          </TabsContent>
          <TabsContent value="docs">
            <DocumentsTab p={p} act={act} />
          </TabsContent>
        </div>
      </Tabs>

      <ProjectForm
        kind={p.kind}
        project={p}
        open={editing}
        onClose={() => setEditing(false)}
        onSaved={async () => {
          setEditing(false)
          await load()
          await onChanged()
        }}
      />
    </div>
  )
}
