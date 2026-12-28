/**
 * WelcomeGate — once per user, after the first sign-in, asks where to
 * begin: an invoice, a list from Excel, or a short tour. Any answer,
 * skipping included, marks it seen
 * (`onboarding.tour_seen.<userId>`); the tour can be replayed any time
 * from the help panel.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { BrandMark } from '@renderer/components/BrandMark'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useRoute } from '@renderer/router'
import { useModules } from '@renderer/state/Modules'
import { ChevronRight, FileSpreadsheet, Map as MapIcon, ReceiptText } from 'lucide-react'
import { type ComponentType, useEffect, useState } from 'react'
import { useHelp } from './HelpContext'
import { fetchOnboardingStatus, readSetting, tourSeenKey, writeFlag } from './onboarding'
import { SHELL_TOUR } from './topics/core'

/**
 * The tour is about the app, not about one company: whoever has several
 * gets it in their first one only.
 */
async function inAnotherCompany(): Promise<boolean> {
  try {
    const res = await window.api.call('companies:list', {})
    return res.ok && res.companies.findIndex((c) => c.isCurrent) > 0
  } catch {
    return false
  }
}

interface WelcomeChoice {
  id: string
  icon: ComponentType<{ className?: string }>
  go: () => void
}

export function WelcomeGate() {
  const t = useT()
  const userId = useOptionalAuth()?.user?.id ?? null
  const { startTour } = useHelp()
  const { navigate } = useRoute()
  const { isEnabled } = useModules()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    void (async () => {
      const [seen, status, elsewhere] = await Promise.all([
        readSetting(tourSeenKey(userId)),
        fetchOnboardingStatus(),
        inAnotherCompany(),
      ])
      if (!cancelled && seen !== '1' && status && !status.suppressWelcome && !elsewhere)
        setOpen(true)
    })()
    return () => {
      cancelled = true
    }
  }, [userId])

  const finish = (then?: () => void) => {
    setOpen(false)
    if (userId) void writeFlag(tourSeenKey(userId), true)
    then?.()
  }

  const choices: WelcomeChoice[] = [
    ...(isEnabled('sales')
      ? [
          {
            id: 'invoice',
            icon: ReceiptText,
            go: () => navigate('sales', { action: 'new', tab: 'invoices' }),
          },
        ]
      : []),
    {
      id: 'import',
      icon: FileSpreadsheet,
      go: () => navigate(isEnabled('inventory') ? 'inventory' : 'customers'),
    },
    {
      id: 'tour',
      icon: MapIcon,
      go: () => {
        navigate('dashboard')
        startTour(SHELL_TOUR)
      },
    },
  ]

  return (
    <Dialog open={open} onOpenChange={(o) => !o && finish()}>
      <DialogContent className="max-w-lg" data-testid="welcome-dialog">
        <DialogHeader>
          <BrandMark className="mb-2 size-12" />
          <DialogTitle className="text-xl">{t('help.welcome.title')}</DialogTitle>
          <DialogDescription>{t('help.welcome.body')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {choices.map(({ id, icon: Icon, go }) => (
            <button
              key={id}
              type="button"
              onClick={() => finish(go)}
              className="group flex items-center gap-4 rounded-lg border p-3.5 text-left transition-colors hover:border-primary/50 hover:bg-accent active:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={id === 'tour' ? 'welcome-start-tour' : `welcome-${id}`}
            >
              <Icon className="size-5 shrink-0 text-primary" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">{t(`help.welcome.${id}.title`)}</span>
                <span className="block text-sm text-muted-foreground">
                  {t(`help.welcome.${id}.desc`)}
                </span>
              </span>
              <ChevronRight
                className="size-4 shrink-0 text-muted-foreground group-hover:text-primary"
                aria-hidden
              />
            </button>
          ))}
        </div>
        <DialogFooter className="items-center gap-4 sm:justify-between">
          <p className="text-xs text-muted-foreground">{t('help.welcome.point.help')}</p>
          <Button
            type="button"
            variant="ghost"
            className="shrink-0"
            onClick={() => finish()}
            data-testid="welcome-skip"
          >
            {t('help.welcome.skip')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
