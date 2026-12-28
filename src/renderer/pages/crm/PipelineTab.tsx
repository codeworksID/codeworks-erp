/** The board: one column per active stage with its open deals. */
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { useBaseCurrency } from '@renderer/state/Region'
import type { CrmDeal, CrmStage } from '@shared/ipc-modules/crm'
import { ArrowRightLeft, Plus, ThumbsDown, Trophy } from 'lucide-react'
import { useCallback, useState } from 'react'
import { LoseDealDialog, WinDealDialog } from './CloseDealDialogs'
import { DealDialog } from './DealDialog'
import { stageLabel, useAct, useCrmData } from './kit'

type Open =
  | { dialog: 'edit'; dealId: string | null }
  | { dialog: 'win' | 'lose'; deal: CrmDeal }
  | null

export function PipelineTab({ stages }: { stages: readonly CrmStage[] }) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const currency = useBaseCurrency()
  const { data, error, loading, reload } = useCrmData(
    useCallback(() => window.api.call('crm:listDeals', { status: 'open' }), [])
  )
  const [open, setOpen] = useState<Open>(null)
  const close = () => setOpen(null)
  const done = () => {
    setOpen(null)
    void reload()
  }

  async function move(deal: CrmDeal, stageId: string) {
    if (await act(() => window.api.call('crm:moveDeal', { id: deal.id, stageId }))) await reload()
  }

  const boardTotal = (data?.deals ?? []).reduce(
    (sum, d) => sum.plus(toDecimalSafe(d.expectedValue)),
    toDecimalSafe(0)
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="crm-pipeline">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground" data-testid="crm-pipeline-summary">
          {data && (
            <>
              {t('crm.stages.openDeals', { count: data.deals.length })}
              <span className="px-1.5" aria-hidden>
                ·
              </span>
              <span className="font-medium tabular-nums text-foreground">
                {f.money(boardTotal.toFixed(), currency)}
              </span>
            </>
          )}
        </p>
        <Button
          size="sm"
          onClick={() => setOpen({ dialog: 'edit', dealId: null })}
          data-testid="crm-pipeline-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('crm.deal.new')}
        </Button>
      </div>
      {error && <ErrorNotice message={error} testId="crm-pipeline-error" />}
      {/* The columns share the width; many stages scroll sideways instead of shrinking. */}
      <div
        className="grid min-h-0 flex-1 auto-cols-[minmax(15rem,1fr)] grid-flow-col grid-rows-[minmax(0,1fr)] gap-3 overflow-x-auto"
        aria-busy={loading}
        data-testid="crm-board"
      >
        {stages.map((stage) => {
          const deals = (data?.deals ?? []).filter((d) => d.stageId === stage.id)
          const total = deals.reduce(
            (sum, d) => sum.plus(toDecimalSafe(d.expectedValue)),
            toDecimalSafe(0)
          )
          const name = stageLabel(t, { key: stage.systemKey, name: stage.name })
          return (
            <section
              key={stage.id}
              aria-label={name}
              className="flex min-h-0 min-w-0 flex-col rounded-xl border bg-muted/50"
              data-testid={`crm-stage-${stage.id}`}
            >
              <header className="border-b px-3 py-2">
                <h2 className="flex items-center justify-between gap-2 text-sm font-semibold">
                  <span className="truncate">{name}</span>
                  <span className="tabular-nums text-muted-foreground">{deals.length}</span>
                </h2>
                <p className="text-xs tabular-nums text-muted-foreground">
                  {f.money(total.toFixed(), currency)}
                </p>
              </header>
              <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
                {deals.map((deal) => (
                  <li
                    key={deal.id}
                    className="@container flex flex-col gap-2 rounded-lg border bg-card p-3 text-sm shadow-xs"
                    data-testid={`crm-card-${deal.id}`}
                  >
                    <button
                      type="button"
                      className="min-w-0 text-left"
                      onClick={() => setOpen({ dialog: 'edit', dealId: deal.id })}
                    >
                      <span className="block break-words font-medium hover:underline">
                        {deal.title}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {deal.customerName ?? deal.leadName ?? t('crm.deal.noCustomer')}
                      </span>
                    </button>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-medium tabular-nums">
                        {f.money(deal.expectedValue, currency)}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {deal.ownerName}
                      </span>
                    </div>
                    <div className="flex gap-1">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 flex-1 px-2 text-xs"
                            data-testid={`crm-move-${deal.id}`}
                          >
                            <ArrowRightLeft className="size-3.5" aria-hidden />
                            {t('crm.action.move')}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start">
                          {stages
                            .filter((s) => s.id !== deal.stageId)
                            .map((s) => (
                              <DropdownMenuItem key={s.id} onSelect={() => void move(deal, s.id)}>
                                {stageLabel(t, { key: s.systemKey, name: s.name })}
                              </DropdownMenuItem>
                            ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        title={t('crm.action.win')}
                        onClick={() => setOpen({ dialog: 'win', deal })}
                        data-testid={`crm-win-${deal.id}`}
                      >
                        <Trophy className="size-3.5" aria-hidden />
                        {/* Narrow columns keep the icon; the name stays for screen readers. */}
                        <span className="sr-only @[15rem]:not-sr-only">{t('crm.action.win')}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        title={t('crm.action.lose')}
                        onClick={() => setOpen({ dialog: 'lose', deal })}
                        data-testid={`crm-lose-${deal.id}`}
                      >
                        <ThumbsDown className="size-3.5" aria-hidden />
                        <span className="sr-only @[15rem]:not-sr-only">{t('crm.action.lose')}</span>
                      </Button>
                    </div>
                  </li>
                ))}
                {!loading && deals.length === 0 && (
                  <li className="px-1 py-2 text-xs text-muted-foreground">
                    {t('crm.pipeline.empty')}
                  </li>
                )}
              </ul>
            </section>
          )
        })}
      </div>
      {open?.dialog === 'edit' && (
        <DealDialog dealId={open.dealId} stages={stages} onClose={close} onSaved={done} />
      )}
      {open?.dialog === 'win' && <WinDealDialog deal={open.deal} onClose={close} onDone={done} />}
      {open?.dialog === 'lose' && <LoseDealDialog deal={open.deal} onClose={close} onDone={done} />}
    </div>
  )
}
