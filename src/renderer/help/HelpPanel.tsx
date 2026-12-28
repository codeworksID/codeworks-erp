/**
 * HelpPanel — the (?) side panel: the current page's tutorial (what the
 * page is for, step-by-step how-tos, tips, related pages) plus buttons to
 * run the page's spotlight tour or replay the welcome tour.
 */
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { getRouteDef, type ParamlessRouteKey, useRoute } from '@renderer/router'
import { ArrowRight, CircleHelp, Lightbulb, PlayCircle, RotateCcw, X } from 'lucide-react'
import { useOptionalHelp } from './HelpContext'
import { SHELL_TOUR } from './topics/core'
import { helpTopicFor } from './topics/index'

export function HelpPanel({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  const { route, navigate } = useRoute()
  const help = useOptionalHelp()
  const def = getRouteDef(route)
  const topic = helpTopicFor(route, def.parent)

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l bg-background shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:slide-in-from-right"
          data-testid="help-panel"
          aria-describedby={undefined}
        >
          <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-xs font-medium text-primary">
                <CircleHelp className="size-3.5" aria-hidden />
                {t('help.panel.eyebrow')}
              </p>
              <DialogPrimitive.Title
                className="mt-0.5 text-lg font-semibold"
                data-testid="help-panel-title"
              >
                {topic ? t(topic.titleKey) : t(def.labelKey)}
              </DialogPrimitive.Title>
            </div>
            <DialogPrimitive.Close
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t('ui.close')}
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {topic ? (
              <>
                <p
                  className="text-sm leading-relaxed text-muted-foreground"
                  data-testid="help-panel-summary"
                >
                  {t(topic.summaryKey)}
                </p>
                {topic.tour && topic.tour.length > 0 && help && (
                  <Button
                    type="button"
                    className="w-full"
                    onClick={() => topic.tour && help.startTour(topic.tour)}
                    data-testid="help-start-page-tour"
                  >
                    <PlayCircle className="size-4" aria-hidden />
                    {t('help.panel.pageTour')}
                  </Button>
                )}
                {topic.sections.map((section, si) => (
                  <section key={section.titleKey} data-testid={`help-section-${si}`}>
                    <h3 className="mb-2 text-sm font-semibold">{t(section.titleKey)}</h3>
                    <ol className="space-y-2">
                      {section.stepKeys.map((key, i) => (
                        <li key={key} className="flex gap-2.5 text-sm leading-relaxed">
                          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[0.6875rem] font-semibold text-primary">
                            {i + 1}
                          </span>
                          <span>{t(key)}</span>
                        </li>
                      ))}
                    </ol>
                  </section>
                ))}
                {topic.tipKeys && topic.tipKeys.length > 0 && (
                  <section className="rounded-lg border border-amber-300/60 bg-amber-50 p-3 dark:border-amber-500/30 dark:bg-amber-500/10">
                    <h3 className="mb-1.5 flex items-center gap-1.5 text-sm font-semibold text-amber-900 dark:text-amber-200">
                      <Lightbulb className="size-4" aria-hidden />
                      {t('help.panel.tips')}
                    </h3>
                    <ul className="list-disc space-y-1 pl-5 text-sm text-amber-900/90 dark:text-amber-100/90">
                      {topic.tipKeys.map((key) => (
                        <li key={key}>{t(key)}</li>
                      ))}
                    </ul>
                  </section>
                )}
                {topic.related && topic.related.length > 0 && (
                  <section>
                    <h3 className="mb-2 text-sm font-semibold">{t('help.panel.related')}</h3>
                    <div className="flex flex-wrap gap-2">
                      {topic.related.map((r) => (
                        <Button
                          key={r}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            onOpenChange(false)
                            navigate(r as ParamlessRouteKey)
                          }}
                          data-testid={`help-related-${r}`}
                        >
                          {t(getRouteDef(r).labelKey)}
                          <ArrowRight className="size-3.5" aria-hidden />
                        </Button>
                      ))}
                    </div>
                  </section>
                )}
              </>
            ) : (
              <p className="text-sm text-muted-foreground" data-testid="help-panel-empty">
                {t('help.panel.noTopic')}
              </p>
            )}
          </div>

          <div className="space-y-2 border-t px-5 py-3">
            {help && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start"
                onClick={() => help.startTour(SHELL_TOUR)}
                data-testid="help-replay-welcome"
              >
                <RotateCcw className="size-4 text-primary" aria-hidden />
                {t('help.panel.replayWelcome')}
              </Button>
            )}
            <p className="px-3 text-xs text-muted-foreground">{t('help.panel.shortcut')}</p>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
