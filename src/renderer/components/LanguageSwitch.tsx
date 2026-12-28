/**
 * LanguageSwitch — a globe button that lists every language by its own
 * name. Used in the top bar and on the screens shown before sign-in, so
 * people can pick their language before they ever reach Settings. The
 * choice is remembered like the one in Settings.
 */
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { isLocale, useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { LOCALE_NAMES, UI_LOCALES } from '@shared/locales'
import { Globe } from 'lucide-react'

export function LanguageSwitch({ className }: { className?: string }) {
  const t = useT()
  const { locale, setLocale } = useLocale()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn('gap-1.5 px-2 text-muted-foreground hover:text-foreground', className)}
          title={LOCALE_NAMES[locale]}
          aria-label={`${t('settings.locale')}: ${LOCALE_NAMES[locale]}`}
          data-testid="language-switch"
        >
          <Globe aria-hidden />
          <span className="uppercase">{locale}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48" data-testid="language-menu">
        <DropdownMenuRadioGroup
          value={locale}
          onValueChange={(next) => {
            if (isLocale(next)) setLocale(next)
          }}
        >
          {UI_LOCALES.map((code) => (
            <DropdownMenuRadioItem key={code} value={code} data-testid={`language-option-${code}`}>
              <span lang={code}>{LOCALE_NAMES[code]}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
