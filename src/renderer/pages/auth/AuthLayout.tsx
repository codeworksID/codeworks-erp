/**
 * The two-sided page around sign-in and first-run setup: the brand on the
 * left (the ledger lines of the mark, large), the form on the right.
 */
import { BrandMark } from '@renderer/components/BrandMark'
import { LanguageSwitch } from '@renderer/components/LanguageSwitch'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import type { ReactNode } from 'react'

export function AuthLayout({
  aside,
  children,
  wide = false,
}: {
  aside: ReactNode
  children: ReactNode
  /** More room for a form with two columns. */
  wide?: boolean
}) {
  const t = useT()
  return (
    <div className="relative grid min-h-screen w-full bg-card antialiased lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <LanguageSwitch className="absolute right-6 top-6 z-20" />
      <div className="relative hidden flex-col justify-between overflow-hidden bg-[#0B4DB8] p-12 text-white dark:bg-[#0A2A5E] lg:sticky lg:top-0 lg:flex lg:h-screen xl:p-16">
        <svg
          viewBox="0 0 48 48"
          className="pointer-events-none absolute -bottom-[18%] -right-[22%] w-[95%] text-white/[0.07]"
          aria-hidden
        >
          <g fill="currentColor">
            <rect x="14" y="7" width="25" height="6" rx="3" />
            <rect x="9" y="16" width="13" height="6" rx="3" />
            <rect x="9" y="25" width="13" height="6" rx="3" />
            <rect x="14" y="34" width="25" height="6" rx="3" />
          </g>
        </svg>
        <div className="settle relative flex items-center gap-3">
          <BrandMark className="size-10 shrink-0 rounded-[10px] ring-1 ring-white/25" />
          <div>
            <p className="font-semibold leading-tight tracking-tight">{t('app.title')}</p>
            <p className="text-xs text-white/75">{t('login.tagline')}</p>
          </div>
        </div>
        <div className="relative max-w-md">{aside}</div>
      </div>
      <div className="flex items-center justify-center p-6 sm:p-12">
        <div className={cn('w-full', wide ? 'max-w-xl' : 'max-w-sm')}>
          <BrandMark className="mb-8 size-10 lg:hidden" />
          {children}
        </div>
      </div>
    </div>
  )
}
