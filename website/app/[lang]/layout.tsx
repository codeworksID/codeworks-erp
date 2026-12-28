import { Github } from 'lucide-react'
import type { Metadata } from 'next'
import { Plus_Jakarta_Sans } from 'next/font/google'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import type { ReactNode } from 'react'
import '../globals.css'
import { BrandMark } from '@/components/BrandMark'
import { LangSwitch } from '@/components/LangSwitch'
import { MobileNav } from '@/components/MobileNav'
import { MotionRoot } from '@/components/MotionRoot'
import { NavLink } from '@/components/NavLink'
import { asLang, isLang, LANGS, t } from '@/lib/i18n'
import { availableLegalDocs } from '@/lib/legal'
import {
  downloadUrl,
  LICENSE_URL,
  SITE_URL,
  SOURCE_PUBLISHED,
  SOURCE_URL,
  supportContacts,
} from '@/lib/site'

// The desktop app ships the same typeface; it was drawn for the city of Jakarta.
const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  variable: '--font-jakarta',
  display: 'swap',
})

// The download link and the support contacts are read when a page is served, so
// changing them on the server needs no new build.
export const dynamic = 'force-dynamic'

const LANGUAGE_NAMES = { id: 'Bahasa Indonesia', en: 'English' } as const

export function generateStaticParams() {
  return LANGS.map((lang) => ({ lang }))
}

export async function generateMetadata(props: {
  params: Promise<{ lang: string }>
}): Promise<Metadata> {
  const lang = asLang((await props.params).lang)
  const d = t(lang).meta
  return {
    metadataBase: new URL(SITE_URL),
    title: { default: d.title, template: '%s · CodeWorks ERP' },
    description: d.description,
  }
}

function Logo() {
  return (
    <span className="flex items-center gap-2 font-semibold tracking-tight">
      <BrandMark className="size-7 shrink-0" />
      CodeWorks ERP
    </span>
  )
}

export default async function LangLayout(props: {
  children: ReactNode
  params: Promise<{ lang: string }>
}) {
  const { lang: raw } = await props.params
  if (!isLang(raw)) notFound()
  const lang = raw
  const d = t(lang)
  const other = lang === 'id' ? 'en' : 'id'
  const { email: support, whatsapp: wa } = supportContacts()
  const legalDocs = availableLegalDocs(lang)

  const pageLinks = [
    { href: `/${lang}#features`, label: d.nav.features },
    { href: `/${lang}/download`, label: d.nav.download },
    { href: `/${lang}/faq`, label: d.nav.faq },
  ]
  // 44px rows so every footer link is a comfortable tap target.
  const footerLink = 'flex min-h-11 items-center hover:text-ink'

  return (
    <html lang={lang} className={jakarta.variable}>
      <body className="flex min-h-screen flex-col font-sans">
        <MotionRoot />
        <a
          href="#content"
          className="btn btn-primary fixed top-2 left-2 z-40 -translate-y-20 focus:translate-y-0"
        >
          {d.nav.skip}
        </a>
        <header className="site-header sticky top-0 z-30 border-b border-line/70 bg-paper/80 backdrop-blur-md">
          <div className="mx-auto flex h-16 max-w-6xl items-center gap-4 px-4">
            <Link
              href={`/${lang}`}
              className="flex min-h-11 shrink-0 items-center whitespace-nowrap"
            >
              <Logo />
            </Link>
            <nav
              aria-label={d.nav.main}
              className="mx-auto hidden items-center gap-1 text-sm md:flex"
            >
              {pageLinks.map((l) => (
                <NavLink key={l.href} href={l.href} label={l.label} />
              ))}
            </nav>
            <div className="ml-auto flex items-center gap-1.5 whitespace-nowrap text-sm md:ml-0">
              <LangSwitch
                to={other}
                label={LANGUAGE_NAMES[other]}
                className="hidden min-h-11 items-center px-2.5 text-ink-soft underline-offset-8 transition hover:text-ink hover:underline md:inline-flex"
              />
              {SOURCE_PUBLISHED && (
                <a
                  href={SOURCE_URL}
                  rel="noopener"
                  className="hidden min-h-11 items-center gap-1.5 px-3 text-ink-soft underline-offset-8 transition hover:text-ink hover:underline md:inline-flex"
                >
                  <Github className="size-4" aria-hidden />
                  {d.nav.source}
                </a>
              )}
              {downloadUrl() && (
                <Link href={`/${lang}/download`} className="btn btn-primary !px-4 !py-2 text-sm">
                  {d.nav.download}
                </Link>
              )}
              <MobileNav
                label={d.nav.menu}
                links={[
                  ...pageLinks,
                  ...(SOURCE_PUBLISHED ? [{ href: SOURCE_URL, label: d.nav.source }] : []),
                ]}
                language={{ to: other, label: LANGUAGE_NAMES[other] }}
              />
            </div>
          </div>
        </header>

        <main id="content" className="flex-1">
          {props.children}
        </main>

        <footer className="mt-24 border-t border-line">
          <div className="mx-auto grid max-w-6xl gap-10 px-4 py-14 text-sm sm:grid-cols-4">
            <div className="sm:col-span-2">
              <Logo />
              <p className="mt-3 max-w-xs text-muted">{d.footer.tagline}</p>
            </div>
            <div className="flex flex-col text-ink-soft">
              {pageLinks.slice(1).map((l) => (
                <Link key={l.href} href={l.href} className={footerLink}>
                  {l.label}
                </Link>
              ))}
              {SOURCE_PUBLISHED && (
                <a href={SOURCE_URL} rel="noopener" className={footerLink}>
                  {d.nav.source}
                </a>
              )}
              {legalDocs.map((doc) => (
                <Link key={doc} href={`/${lang}/legal/${doc}`} className={footerLink}>
                  {d.legal[doc]}
                </Link>
              ))}
            </div>
            {(support || wa) && (
              <div className="flex flex-col text-ink-soft">
                <p className="flex min-h-11 items-center font-medium text-ink">
                  {d.footer.support}
                </p>
                {support && (
                  <a href={`mailto:${support}`} className={footerLink}>
                    {support}
                  </a>
                )}
                {wa && (
                  <a
                    href={`https://wa.me/${wa.replace(/\D/g, '')}`}
                    rel="noopener"
                    className={footerLink}
                  >
                    WhatsApp {wa}
                  </a>
                )}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-x-1 border-t border-line py-3 text-xs text-muted">
            <span>© {new Date().getFullYear()} CodeWorks.</span>
            {SOURCE_PUBLISHED ? (
              <a
                href={LICENSE_URL}
                rel="noopener"
                className="inline-flex min-h-11 items-center underline-offset-4 hover:underline"
              >
                {d.footer.license}
              </a>
            ) : (
              <span className="inline-flex min-h-11 items-center">{d.footer.license}</span>
            )}
          </div>
        </footer>
      </body>
    </html>
  )
}
