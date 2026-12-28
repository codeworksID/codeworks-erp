/** Every deal, won and lost ones included. */
import { DataTable } from '@renderer/components/DataTable'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { DateCell, Field, MoneyCell } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import type { CrmDeal, CrmStage } from '@shared/ipc-modules/crm'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { DealDialog } from './DealDialog'
import { CrmStatusBadge, DEAL_STATUSES, stageLabel, useAct, useCrmData } from './kit'

type Open = { dialog: 'edit'; dealId: string | null } | { dialog: 'delete'; deal: CrmDeal } | null

export function DealsTab({ stages }: { stages: readonly CrmStage[] }) {
  const t = useT()
  const act = useAct()
  const navigate = useOptionalRoute()?.navigate
  const [status, setStatus] = useState<CrmDeal['status'] | 'all'>('all')
  const { data, error, loading, reload } = useCrmData(
    useCallback(
      () => window.api.call('crm:listDeals', status === 'all' ? {} : { status }),
      [status]
    )
  )
  const [open, setOpen] = useState<Open>(null)
  const close = () => setOpen(null)
  const done = useCallback(() => {
    setOpen(null)
    void reload()
  }, [reload])

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<CrmDeal & RowData>()
    const firstStage = stages[0]
    // Moving a lost deal opens it again; a stage since switched off is not a target.
    const reopen = async (deal: CrmDeal) => {
      const stage = stages.find((s) => s.id === deal.stageId) ?? firstStage
      if (!stage) return
      const moved = await act(() =>
        window.api.call('crm:moveDeal', { id: deal.id, stageId: stage.id })
      )
      if (moved) done()
    }
    return [
      helper.accessor('title', {
        header: t('crm.deal.title'),
        meta: { grow: 2 },
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate font-medium">{info.getValue()}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {info.row.original.customerName ?? info.row.original.leadName}
            </span>
          </span>
        ),
      }),
      helper.accessor((d) => stageLabel(t, { key: d.stageKey, name: d.stageName }), {
        id: 'stage',
        header: t('crm.field.stage'),
        size: 140,
      }),
      helper.accessor('status', {
        header: t('crm.field.status'),
        size: 100,
        cell: (info) => <CrmStatusBadge status={info.getValue()} />,
      }),
      helper.accessor('expectedValue', {
        header: t('crm.field.expectedValue'),
        size: 150,
        meta: { align: 'right' },
        cell: (info) => <MoneyCell value={info.getValue()} />,
      }),
      helper.accessor('expectedCloseDate', {
        header: t('crm.deal.closeDate'),
        size: 170,
        cell: (info) => <DateCell value={info.getValue()} />,
      }),
      helper.accessor('ownerName', { header: t('crm.field.owner'), size: 130 }),
      helper.display({
        id: 'actions',
        header: '',
        size: 150,
        cell: (info) => {
          const deal = info.row.original
          const { quoteId } = deal
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: only keeps clicks on the buttons from opening the row.
            // biome-ignore lint/a11y/useKeyWithClickEvents: the buttons inside handle the keyboard.
            <div className="flex w-full justify-end gap-1" onClick={(e) => e.stopPropagation()}>
              {quoteId && navigate && (
                <Button
                  size="sm"
                  variant="link"
                  className="px-1"
                  onClick={() => navigate('quoteDetail', { id: quoteId })}
                >
                  {deal.quoteNumber}
                </Button>
              )}
              {deal.status === 'lost' && (
                <Button size="sm" variant="ghost" onClick={() => void reopen(deal)}>
                  <RotateCcw className="size-4" aria-hidden />
                  {t('crm.action.reopen')}
                </Button>
              )}
              {deal.status !== 'won' && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-8 text-destructive hover:text-destructive"
                  aria-label={t('common.delete')}
                  onClick={() => setOpen({ dialog: 'delete', deal })}
                  data-testid={`crm-deal-delete-${deal.id}`}
                >
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              )}
            </div>
          )
        },
      }),
    ]
  }, [act, done, navigate, stages, t])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="crm-deals">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('crm.field.status')} className="w-44">
          {(p) => (
            <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
              <SelectTrigger id={p.id} data-testid="crm-deals-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('crm.filter.all')}</SelectItem>
                {DEAL_STATUSES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {t(`crm.status.${s}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => setOpen({ dialog: 'edit', dealId: null })}
          data-testid="crm-deals-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('crm.deal.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="crm-deals-error" />
      ) : (
        <DataTable
          columns={columns}
          data={data?.deals ?? []}
          loading={loading && !data}
          onRowClick={(deal) => setOpen({ dialog: 'edit', dealId: deal.id })}
          showFilter
          emptyState={t('crm.deal.empty')}
          emptyDescription={t('crm.deal.emptyBody')}
          ariaLabel={t('crm.tab.deals')}
        />
      )}
      {open?.dialog === 'edit' && (
        <DealDialog dealId={open.dealId} stages={stages} onClose={close} onSaved={done} />
      )}
      {open?.dialog === 'delete' && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && close()}
          title={t('crm.deal.deleteTitle')}
          description={t('crm.deal.deleteBody', { title: open.deal.title })}
          variant="destructive"
          confirmLabel={t('common.delete')}
          onConfirm={async () => {
            if (await act(() => window.api.call('crm:deleteDeal', { id: open.deal.id }))) done()
          }}
          testId="crm-deal-delete"
        />
      )}
    </div>
  )
}
