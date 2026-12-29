/**
 * GettingStartedCard — dashboard checklist for a new business. Each step
 * is ticked off from real data (`onboarding:getStatus`), so it can never
 * claim something is done that isn't. Hidden once everything is done or
 * when the user hides it (`onboarding.checklist_dismissed`).
 */
import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { useRoute } from '@renderer/router'
import { useCompanies } from '@renderer/state/Companies'
import type { OnboardingStatus } from '@shared/ipc'
import { Check, ListChecks, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  CHECKLIST_DISMISSED_KEY,
  fetchOnboardingStatus,
  readSetting,
  writeFlag,
} from './onboarding'

interface ChecklistStep {
  id: string
  done: boolean
  adminOnly?: boolean
  /** Replaces the texts once done, when someone else may have done it. */
  doneKey?: string
  go: () => void
}

export function GettingStartedCard() {
  const t = useT()
  const { navigate } = useRoute()
  const auth = useOptionalAuth()
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  const { isHomeAdmin } = useCompanies()
  const [status, setStatus] = useState<OnboardingStatus | null>(null)
  const [dismissed, setDismissed] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.all([fetchOnboardingStatus(), readSetting(CHECKLIST_DISMISSED_KEY)]).then(
      ([s, d]) => {
        if (cancelled) return
        setStatus(s)
        setDismissed(d === '1')
      }
    )
    return () => {
      cancelled = true
    }
  }, [])

  if (!status || dismissed !== false) return null

  const steps: ChecklistStep[] = [
    {
      id: 'company',
      done: status.companyProfile,
      adminOnly: true,
      go: () => navigate('companyProfile'),
    },
    {
      id: 'customer',
      done: status.customers > 0,
      go: () => navigate('customers', { action: 'new' }),
    },
    {
      id: 'supplier',
      done: status.suppliers > 0,
      go: () => navigate('suppliers', { action: 'new' }),
    },
    { id: 'item', done: status.items > 0, go: () => navigate('inventory', { action: 'new' }) },
    {
      id: 'purchase',
      done: status.purchases > 0,
      go: () => navigate('purchasing', { action: 'new', tab: 'bills' }),
    },
    {
      id: 'invoice',
      done: status.invoices > 0,
      go: () => navigate('sales', { action: 'new', tab: 'invoices' }),
    },
    {
      id: 'backup',
      done: status.backups > 0,
      adminOnly: true,
      // The app makes one by itself on the first day.
      doneKey: 'backupDone',
      go: () => navigate('backup'),
    },
  ]
    .filter((s) => isAdmin || !s.adminOnly)
    .filter((s) => s.id !== 'backup' || isHomeAdmin)

  const doneCount = steps.filter((s) => s.done).length
  if (doneCount === steps.length) return null
  const nextId = steps.find((s) => !s.done)?.id

  const hide = () => {
    setDismissed(true)
    void writeFlag(CHECKLIST_DISMISSED_KEY, true)
  }

  return (
    <section
      className="rounded-xl border bg-card p-5 shadow-xs"
      data-testid="getting-started-card"
      aria-labelledby="getting-started-title"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <ListChecks className="size-5" aria-hidden />
          </div>
          <div>
            <h2 id="getting-started-title" className="text-base font-semibold">
              {t('help.checklist.title')}
            </h2>
            <p className="text-sm text-muted-foreground">{t('help.checklist.subtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm font-medium tabular-nums" data-testid="getting-started-progress">
            {t('help.checklist.progress', { done: doneCount, total: steps.length })}
          </span>
          <button
            type="button"
            onClick={hide}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t('help.checklist.hide')}
            title={t('help.checklist.hide')}
            data-testid="getting-started-hide"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div
          className="h-full rounded-full bg-primary transition-all"
          style={{ width: `${(doneCount / steps.length) * 100}%` }}
        />
      </div>
      <ol className="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {steps.map((step, i) => {
          const text = `help.checklist.${(step.done && step.doneKey) || step.id}`
          return (
            <li
              key={step.id}
              className={cn(
                'flex items-start gap-3 rounded-lg border p-3',
                step.done
                  ? 'bg-muted/30'
                  : step.id === nextId
                    ? 'border-primary/50 bg-primary/5'
                    : ''
              )}
              data-testid={`getting-started-step-${step.id}`}
              data-done={step.done ? 'true' : 'false'}
            >
              <span
                className={cn(
                  'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                  step.done ? 'bg-emerald-500 text-white' : 'bg-muted text-muted-foreground'
                )}
                aria-hidden
              >
                {step.done ? <Check className="size-3.5" /> : i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p
                  className={cn(
                    'text-sm font-medium',
                    step.done && 'text-muted-foreground line-through'
                  )}
                >
                  {t(`${text}.title`)}
                </p>
                <p className="text-xs text-muted-foreground">{t(`${text}.desc`)}</p>
              </div>
              {!step.done && (
                <Button
                  type="button"
                  size="sm"
                  variant={step.id === nextId ? 'default' : 'outline'}
                  className="h-7 shrink-0 px-2.5 text-xs"
                  onClick={step.go}
                  data-testid={`getting-started-go-${step.id}`}
                >
                  {t('help.checklist.start')}
                </Button>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
