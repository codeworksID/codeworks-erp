import { Download as DownloadIcon, Github } from 'lucide-react'
import type { Metadata } from 'next'
import { Shot } from '@/components/Shot'
import { alternates, asLang, t } from '@/lib/i18n'
import { downloadUrl, SOURCE_PUBLISHED, SOURCE_URL } from '@/lib/site'

export async function generateMetadata(props: {
  params: Promise<{ lang: string }>
}): Promise<Metadata> {
  const lang = asLang((await props.params).lang)
  return { title: t(lang).nav.download, alternates: alternates(lang, '/download') }
}

export default async function Download(props: { params: Promise<{ lang: string }> }) {
  const lang = asLang((await props.params).lang)
  const d = t(lang).download
  const url = downloadUrl()

  return (
    <div className="mx-auto max-w-6xl px-4 pt-16 sm:pt-24">
      <div className="grid gap-12 lg:grid-cols-[3fr_2fr]">
        <div>
          <h1 className="display max-w-2xl text-5xl text-balance sm:text-6xl">{d.title}</h1>
          <p className="mt-5 max-w-xl text-lg text-muted">{d.subtitle}</p>
          {url ? (
            <a href={url} className="btn btn-primary mt-9 !px-7 !py-3.5 text-base" rel="noopener">
              <DownloadIcon className="size-4" aria-hidden />
              {d.button}
            </a>
          ) : (
            <p className="mt-9 max-w-xl text-lg" data-testid="download-soon">
              <strong className="font-semibold">{d.soonTitle}</strong> {d.soonBody}
            </p>
          )}
          <p className="mt-4 text-sm text-muted">{d.requirements}</p>
          {url && <p className="mt-2 max-w-xl text-sm text-muted">{d.warning}</p>}
          {SOURCE_PUBLISHED && (
            <a
              href={SOURCE_URL}
              rel="noopener"
              className="mt-2 inline-flex min-h-11 items-center gap-1.5 text-sm text-ink-soft underline-offset-4 hover:underline"
            >
              <Github className="size-4" aria-hidden />
              {d.source}
            </a>
          )}
        </div>

        <section>
          <h2 className="text-lg font-semibold tracking-tight">{d.stepsTitle}</h2>
          <ol className="mt-4 list-decimal divide-y divide-line border-y border-line pl-5 marker:font-semibold">
            {d.steps.map((s) => (
              <li key={s} className="py-4 pl-2">
                {s}
              </li>
            ))}
          </ol>
        </section>
      </div>

      <Shot
        src={`/screens/${lang}/setup.webp`}
        alt={d.setupAlt}
        focus="setup"
        className="mt-16"
        priority
      />
      <p className="mt-4 text-sm text-muted">{d.setupNote}</p>
    </div>
  )
}
