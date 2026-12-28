import { Github, Scale, TriangleAlert } from 'lucide-react'
import type { Metadata } from 'next'
import Link from 'next/link'
import { Shot } from '@/components/Shot'
import { alternates, asLang, t } from '@/lib/i18n'
import { downloadUrl, ISSUES_URL, LICENSE_URL, SOURCE_PUBLISHED, SOURCE_URL } from '@/lib/site'

export async function generateMetadata(props: {
  params: Promise<{ lang: string }>
}): Promise<Metadata> {
  return { alternates: alternates(asLang((await props.params).lang)) }
}

export default async function Home(props: { params: Promise<{ lang: string }> }) {
  const lang = asLang((await props.params).lang)
  const d = t(lang)
  const h = d.home
  const ready = downloadUrl() !== null

  return (
    <>
      <div className="relative isolate">
        {/* Ink-wash landscape, ink only on a transparent background so it sits on the
            page colour. It settles once and sinks away on scroll. */}
        <div
          aria-hidden
          className="ink-parallax pointer-events-none absolute inset-x-0 top-0 -z-10 h-[560px] overflow-hidden sm:h-[700px]"
        >
          {/* biome-ignore lint/performance/noImgElement: decorative backdrop */}
          <img
            src="/ink/landscape.webp"
            alt=""
            fetchPriority="low"
            width={1376}
            height={768}
            className="ink-bleed size-full object-cover object-bottom opacity-60 [mask-image:linear-gradient(to_bottom,transparent,black_18%,black_78%,transparent)]"
          />
        </div>
        {/* Paper-coloured clearing so the headline never sits on ink. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[560px] bg-[radial-gradient(ellipse_42%_48%_at_50%_52%,var(--color-paper)_45%,transparent_100%)] sm:h-[700px]"
        />

        <section className="mx-auto max-w-6xl px-4 pt-20 text-center sm:pt-28">
          <h1 className="display mx-auto max-w-4xl text-5xl sm:text-7xl text-balance">{h.title}</h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg text-ink-soft sm:text-xl text-balance">
            {h.subtitle}
          </p>
          <div className="mt-9 flex flex-wrap justify-center gap-3">
            {/* No download button until there is something to download. */}
            <Link
              href={ready ? `/${lang}/download` : `/${lang}#features`}
              className="btn btn-primary !px-6 !py-3"
            >
              {ready ? h.ctaDownload : h.ctaFeatures}
            </Link>
            {SOURCE_PUBLISHED && (
              <a href={SOURCE_URL} rel="noopener" className="btn btn-outline !px-6 !py-3">
                <Github className="size-4" aria-hidden />
                {h.ctaSource}
              </a>
            )}
          </div>
          <p className="mt-5 text-xs text-balance text-ink-soft">{ready ? h.note : h.noteSoon}</p>
        </section>

        <section className="mx-auto mt-16 max-w-6xl px-4 sm:mt-20">
          <Shot src={`/screens/${lang}/dashboard.webp`} alt={h.dashboardAlt} priority />
          <p className="mt-4 text-sm text-muted">{h.sampleNote}</p>
        </section>
      </div>

      {/* The daily work, then what comes out of it */}
      <section id="features" className="mx-auto mt-28 max-w-6xl scroll-mt-24 px-4">
        <h2 className="display max-w-3xl text-4xl sm:text-5xl">{h.featuresTitle}</h2>
        <div className="mt-14 grid items-center gap-x-12 gap-y-6 lg:grid-cols-[1fr_2fr]">
          <div>
            <h3 className="text-2xl font-semibold tracking-tight">{h.sales.title}</h3>
            <p className="mt-3 text-muted">{h.sales.body}</p>
          </div>
          <Shot src={`/screens/${lang}/sales.webp`} alt={h.salesAlt} sizes="730px" />
        </div>
        <div className="mt-16 grid items-center gap-x-12 gap-y-6 lg:grid-cols-[2fr_1fr]">
          <div className="lg:order-2">
            <h3 className="text-2xl font-semibold tracking-tight">{h.reports.title}</h3>
            <p className="mt-3 text-muted">{h.reports.body}</p>
          </div>
          <Shot src={`/screens/${lang}/reports.webp`} alt={h.reportsAlt} sizes="730px" />
        </div>
      </section>

      {/* The question the app asks on first run, answered as a ledger page */}
      <section className="mx-auto mt-28 max-w-6xl px-4">
        <h2 className="display text-4xl sm:text-5xl">{h.typesTitle}</h2>
        <p className="mt-5 max-w-2xl text-lg text-muted">{h.typesBody}</p>
        <dl className="mt-10 divide-y divide-line border-y border-line">
          {h.types.map((type) => (
            <div key={type.name} className="grid gap-x-12 gap-y-2 py-6 md:grid-cols-2">
              <dt className="text-2xl font-semibold tracking-tight">{type.name}</dt>
              <dd className="text-muted">{type.body}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-6 text-ink-soft">{h.typesPayroll}</p>
      </section>

      {/* Offline gets its own band: it is the reason to pick this app */}
      <section className="mt-28 border-y border-line bg-panel">
        <div className="mx-auto grid max-w-6xl gap-12 px-4 py-20 lg:grid-cols-2">
          <div>
            <h2 className="display text-4xl sm:text-5xl">{h.offline.title}</h2>
            <p className="mt-5 max-w-lg text-lg text-muted">{h.offline.body}</p>
          </div>
          <div>
            <h3 className="font-semibold tracking-tight">{h.offline.onlineTitle}</h3>
            <ul className="mt-4 divide-y divide-black/10 border-y border-black/10">
              {h.offline.online.map((item) => (
                <li key={item} className="py-3.5">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* Smaller features, two by two, no frames */}
      <section className="mx-auto mt-20 max-w-6xl px-4">
        <div className="grid gap-x-16 gap-y-10 sm:grid-cols-2">
          {[h.global, h.backup, h.team, h.efaktur].map((f) => (
            <div key={f.title}>
              <h2 className="text-lg font-semibold tracking-tight">{f.title}</h2>
              <p className="mt-2 text-muted">{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Closing: the hero's ink again, with the licence and the download */}
      <section className="relative isolate mt-28 overflow-hidden px-4 pt-10 pb-24 text-center">
        <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
          {/* biome-ignore lint/performance/noImgElement: decorative backdrop */}
          <img
            src="/ink/landscape.webp"
            alt=""
            loading="lazy"
            width={1376}
            height={768}
            className="size-full object-cover object-bottom opacity-25 [mask-image:linear-gradient(to_bottom,transparent,black_40%,black_80%,transparent)]"
          />
        </div>
        <h2 className="display mx-auto max-w-3xl text-4xl text-balance sm:text-5xl">
          {h.openTitle}
        </h2>
        <p className="mx-auto mt-4 max-w-2xl text-lg text-balance text-ink-soft">
          {SOURCE_PUBLISHED ? h.openBody : h.openBodySoon}
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Link
            href={`/${lang}/${ready ? 'download' : 'faq'}`}
            className="btn btn-primary !px-6 !py-3"
          >
            {ready ? h.ctaDownload : h.ctaFaq}
          </Link>
          {SOURCE_PUBLISHED &&
            (
              [
                [SOURCE_URL, h.openSource, Github],
                [LICENSE_URL, h.openLicense, Scale],
                [ISSUES_URL, h.openIssues, TriangleAlert],
              ] as const
            ).map(([href, label, Icon]) => (
              <a key={href} href={href} rel="noopener" className="btn btn-outline">
                <Icon className="size-4" aria-hidden />
                {label}
              </a>
            ))}
        </div>
      </section>
    </>
  )
}
