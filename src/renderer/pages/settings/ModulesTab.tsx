/**
 * Settings › Modules — the module picker.
 *
 * Lists the modules this version has screens for, grouped by area, each
 * with a switch. Every module is on by default. Switching one off hides
 * its menu and screens; nothing is deleted, and switching it back on
 * shows the same data.
 */
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { ROUTES } from '@renderer/router'
import { useModules } from '@renderer/state/Modules'
import { MODULE_SECTIONS, type SelectableModuleId } from '@shared/modules'
import { LayoutGrid } from 'lucide-react'
import { useState } from 'react'

/** Modules with at least one screen in this version. */
function hasScreens(id: SelectableModuleId): boolean {
  return ROUTES.some((r) => r.module === id)
}

export function ModulesTab() {
  const t = useT()
  const toast = useOptionalToast()
  const modules = useModules()
  const [busy, setBusy] = useState(false)

  async function toggle(id: SelectableModuleId, on: boolean) {
    const next = on
      ? modules.disabled.filter((d) => d !== id)
      : [...modules.disabled.filter((d) => d !== id), id]
    setBusy(true)
    const error = await modules.saveDisabled(next)
    setBusy(false)
    if (error !== null) {
      toast?.toast?.({ title: t('modules.saveFailed'), description: error, variant: 'destructive' })
    }
  }

  return (
    <Card data-testid="modules-tab">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <LayoutGrid className="size-5" aria-hidden />
          {t('modules.title')}
        </CardTitle>
        <CardDescription>{t('modules.desc')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {MODULE_SECTIONS.map((section) => {
          const ids = section.ids.filter(hasScreens)
          if (ids.length === 0) return null
          return (
            <section key={section.key} className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold text-muted-foreground">
                {t(`modules.section.${section.key}`)}
              </h3>
              <ul className="flex flex-col divide-y rounded-md border">
                {ids.map((id) => {
                  const on = !modules.disabled.includes(id)
                  return (
                    <li
                      key={id}
                      className="flex items-center justify-between gap-4 px-4 py-3"
                      data-testid={`module-row-${id}`}
                    >
                      <div className="min-w-0">
                        <div className="font-medium">{t(`modules.name.${id}`)}</div>
                        <p className="text-sm text-muted-foreground">{t(`modules.desc.${id}`)}</p>
                      </div>
                      <label
                        className={cn(
                          'relative inline-flex shrink-0 items-center',
                          busy ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                        )}
                      >
                        <input
                          type="checkbox"
                          role="switch"
                          aria-checked={on}
                          className="peer sr-only"
                          checked={on}
                          disabled={busy}
                          aria-label={t(`modules.name.${id}`)}
                          data-testid={`module-switch-${id}`}
                          onChange={(e) => void toggle(id, e.target.checked)}
                        />
                        <span className="h-5 w-9 rounded-full bg-muted transition-colors peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring" />
                        <span className="absolute left-0.5 size-4 rounded-full bg-background shadow transition-transform peer-checked:translate-x-4" />
                      </label>
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </CardContent>
    </Card>
  )
}
