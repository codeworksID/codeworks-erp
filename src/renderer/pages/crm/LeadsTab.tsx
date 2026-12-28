/** Leads with status filter and search. */
import { DataTable } from '@renderer/components/DataTable'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import type { CrmLead, CrmStage } from '@shared/ipc-modules/crm'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { Handshake, Plus, Trash2 } from 'lucide-react'
import { useCallback, useDeferredValue, useMemo, useState } from 'react'
import { DealDialog } from './DealDialog'
import { CrmStatusBadge, LEAD_STATUSES, useAct, useCrmData } from './kit'
import { LeadDialog } from './LeadDialog'

type Open =
  | { dialog: 'edit'; lead: CrmLead | null }
  | { dialog: 'deal' | 'delete'; lead: CrmLead }
  | null

export function LeadsTab({ stages }: { stages: readonly CrmStage[] }) {
  const t = useT()
  const act = useAct()
  const [status, setStatus] = useState<CrmLead['status'] | 'all'>('all')
  const [searchText, setSearchText] = useState('')
  const search = useDeferredValue(searchText.trim())
  const { data, error, loading, reload } = useCrmData(
    useCallback(
      () =>
        window.api.call('crm:listLeads', {
          ...(status === 'all' ? {} : { status }),
          ...(search ? { search } : {}),
        }),
      [status, search]
    )
  )
  const [open, setOpen] = useState<Open>(null)
  const close = () => setOpen(null)
  const done = () => {
    setOpen(null)
    void reload()
  }

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<CrmLead & RowData>()
    return [
      helper.accessor('contactName', {
        header: t('crm.lead.contactName'),
        meta: { grow: 2 },
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate font-medium">{info.getValue()}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {info.row.original.company}
            </span>
          </span>
        ),
      }),
      helper.accessor((r) => r.email ?? r.phone ?? '', {
        id: 'contact',
        header: t('crm.lead.contact'),
        cell: (info) => <span className="block truncate text-xs">{info.getValue()}</span>,
      }),
      helper.accessor('status', {
        header: t('crm.field.status'),
        size: 130,
        cell: (info) => <CrmStatusBadge status={info.getValue()} />,
      }),
      helper.accessor('openDeals', {
        header: t('crm.lead.openDeals'),
        size: 170,
        meta: { align: 'right' },
        cell: (info) => <span className="block text-right tabular-nums">{info.getValue()}</span>,
      }),
      helper.accessor('ownerName', { header: t('crm.field.owner'), size: 140 }),
      helper.display({
        id: 'actions',
        header: '',
        size: 170,
        cell: (info) => {
          const lead = info.row.original
          return (
            <div className="flex w-full justify-end gap-1">
              {lead.status !== 'disqualified' && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={(e) => {
                    e.stopPropagation()
                    setOpen({ dialog: 'deal', lead })
                  }}
                  data-testid={`crm-lead-deal-${lead.id}`}
                >
                  <Handshake className="size-4" aria-hidden />
                  {t('crm.deal.new')}
                </Button>
              )}
              <Button
                size="icon"
                variant="ghost"
                className="size-8 text-destructive hover:text-destructive"
                aria-label={t('common.delete')}
                onClick={(e) => {
                  e.stopPropagation()
                  setOpen({ dialog: 'delete', lead })
                }}
                data-testid={`crm-lead-delete-${lead.id}`}
              >
                <Trash2 className="size-4" aria-hidden />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [t])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="crm-leads">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('crm.field.status')} className="w-44">
          {(p) => (
            <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
              <SelectTrigger id={p.id} data-testid="crm-leads-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('crm.filter.all')}</SelectItem>
                {LEAD_STATUSES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {t(`crm.status.${s}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <Field label={t('common.search')} className="w-64">
          <Input
            value={searchText}
            maxLength={100}
            onChange={(e) => setSearchText(e.target.value)}
            data-testid="crm-leads-search"
          />
        </Field>
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => setOpen({ dialog: 'edit', lead: null })}
          data-testid="crm-leads-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('crm.lead.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="crm-leads-error" />
      ) : (
        <DataTable
          columns={columns}
          data={data?.leads ?? []}
          loading={loading && !data}
          onRowClick={(lead) => setOpen({ dialog: 'edit', lead })}
          showFilter={false}
          emptyState={t('crm.lead.empty')}
          emptyDescription={t('crm.lead.emptyBody')}
          ariaLabel={t('crm.tab.leads')}
        />
      )}
      {open?.dialog === 'edit' && <LeadDialog lead={open.lead} onClose={close} onSaved={done} />}
      {open?.dialog === 'deal' && (
        <DealDialog dealId={null} lead={open.lead} stages={stages} onClose={close} onSaved={done} />
      )}
      {open?.dialog === 'delete' && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && close()}
          title={t('crm.lead.deleteTitle')}
          description={t('crm.lead.deleteBody', { name: open.lead.contactName })}
          variant="destructive"
          confirmLabel={t('common.delete')}
          onConfirm={async () => {
            if (await act(() => window.api.call('crm:deleteLead', { id: open.lead.id }))) done()
          }}
          testId="crm-lead-delete"
        />
      )}
    </div>
  )
}
