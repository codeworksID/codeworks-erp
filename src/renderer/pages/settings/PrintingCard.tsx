/**
 * PrintingCard — how documents and reports print (settings key
 * `print.method`, read by main on every print):
 *   - 'system': open the PDF in the computer's own PDF app and print from
 *     there with the OS's print dialog (default on Windows / Linux),
 *   - 'dialog': Electron's print dialog straight from the app (default on
 *     macOS, where it already is the native print sheet).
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
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { FileText, Printer } from 'lucide-react'
import { useEffect, useState } from 'react'

type PrintMethod = 'system' | 'dialog'

export const PRINT_METHOD_KEY = 'print.method'

/** Same default as main's resolvePrintMethod: macOS → dialog, else system. */
export function defaultPrintMethod(userAgent: string = navigator.userAgent): PrintMethod {
  return /Mac/i.test(userAgent) ? 'dialog' : 'system'
}

const OPTIONS: ReadonlyArray<{ value: PrintMethod; icon: typeof Printer }> = [
  { value: 'system', icon: FileText },
  { value: 'dialog', icon: Printer },
]

export function PrintingCard() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [method, setMethod] = useState<PrintMethod | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      let stored = ''
      try {
        const res = await window.api.getSettings({})
        if (res?.ok) stored = res.settings.find((s) => s.key === PRINT_METHOD_KEY)?.value ?? ''
      } catch {
        // Fall back to the platform default.
      }
      if (!cancelled) {
        setMethod(stored === 'system' || stored === 'dialog' ? stored : defaultPrintMethod())
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const choose = async (next: PrintMethod) => {
    const prev = method
    setMethod(next)
    try {
      const res = await window.api.setSetting({ key: PRINT_METHOD_KEY, value: next })
      if (!res.ok) throw new Error(res.message)
      toast?.({ title: t('settings.saved') })
    } catch (err) {
      setMethod(prev)
      toast?.({
        title: t('settings.print.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }

  return (
    <Card data-testid="printing-card">
      <CardHeader>
        <CardTitle>{t('settings.print.title')}</CardTitle>
        <CardDescription>{t('settings.print.desc')}</CardDescription>
      </CardHeader>
      <CardContent>
        <fieldset
          className="m-0 grid gap-3 border-0 p-0 md:grid-cols-2"
          aria-label={t('settings.print.title')}
        >
          {OPTIONS.map(({ value, icon: Icon }) => {
            const selected = method === value
            return (
              <label
                key={value}
                className={cn(
                  'flex cursor-pointer items-start gap-3 rounded-lg border p-4 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                  selected ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/50'
                )}
              >
                <input
                  type="radio"
                  name="print-method"
                  value={value}
                  checked={selected}
                  disabled={method === null}
                  onChange={() => void choose(value)}
                  className="sr-only"
                  data-testid={`print-method-${value}`}
                />
                <Icon
                  className={cn(
                    'mt-0.5 size-5 shrink-0',
                    selected ? 'text-primary' : 'text-muted-foreground'
                  )}
                  aria-hidden
                />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {t(`settings.print.${value}.title`)}
                    {value === defaultPrintMethod() && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
                        {t('settings.print.recommended')}
                      </span>
                    )}
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {t(`settings.print.${value}.desc`)}
                  </span>
                </span>
              </label>
            )
          })}
        </fieldset>
      </CardContent>
    </Card>
  )
}
