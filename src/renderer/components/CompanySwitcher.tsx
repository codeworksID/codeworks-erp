/**
 * CompanySwitcher — which company this window works in, in the top bar.
 *
 * Hidden for someone with a single company who cannot create another one.
 * A company whose file is missing is listed but cannot be opened.
 */
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { companyErrorMessage, openCompany, STAYED, useCompanies } from '@renderer/state/Companies'
import { Building2, Check, ChevronsUpDown, Settings2 } from 'lucide-react'
import { useState } from 'react'

export interface CompanySwitcherProps {
  /** Opens Settings on the Companies tab; omit to hide the entry. */
  onManage?: (() => void) | undefined
  /** Test hook: replaces the window reload after a switch. */
  reload?: (() => void) | undefined
}

export function CompanySwitcher({ onManage, reload }: CompanySwitcherProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const { companies, current, isHomeAdmin } = useCompanies()
  const [busy, setBusy] = useState(false)

  if (!companies || !current) return null
  if (companies.length === 1 && !(isHomeAdmin && current.role === 'admin')) return null

  const open = async (companyId: number) => {
    if (busy || companyId === current.id) return
    setBusy(true)
    let refused: string | null
    try {
      refused = await openCompany(companyId, reload)
    } catch {
      refused = 'FAILED'
    }
    if (refused === null) return
    setBusy(false)
    if (refused === STAYED) return
    toast?.({
      title: t('companies.switchFailed'),
      description: companyErrorMessage(t, refused),
      variant: 'destructive',
    })
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          className="h-8 max-w-40 gap-2 xl:max-w-52 px-2.5"
          aria-label={t('companies.switcher.label', { name: current.name })}
          title={current.name}
          data-testid="company-switcher"
        >
          <Building2 className="size-4 shrink-0 text-primary" aria-hidden />
          <span className="truncate text-xs font-semibold" data-testid="company-switcher-current">
            {current.name}
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72 p-1.5" data-testid="company-switcher-menu">
        <DropdownMenuLabel>{t('companies.switcher.title')}</DropdownMenuLabel>
        <div className="max-h-80 overflow-y-auto">
          {companies.map((company) => (
            <DropdownMenuItem
              key={company.id}
              disabled={!company.available}
              onSelect={() => void open(company.id)}
              title={company.available ? undefined : t('companies.unavailable')}
              className="cursor-pointer gap-2 py-2"
              data-testid={`company-switcher-item-${company.id}`}
              aria-current={company.isCurrent ? 'true' : undefined}
            >
              <Check
                className={cn('size-4 text-primary', !company.isCurrent && 'invisible')}
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{company.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {company.available
                    ? `${company.country} · ${company.baseCurrency} · ${t(`companies.role.${company.role}`)}`
                    : t('companies.unavailable')}
                </span>
              </span>
            </DropdownMenuItem>
          ))}
        </div>
        {onManage && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={onManage}
              className="cursor-pointer gap-2 py-2"
              data-testid="company-switcher-manage"
            >
              <Settings2 className="size-4 text-muted-foreground" aria-hidden />
              {t('companies.switcher.manage')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
