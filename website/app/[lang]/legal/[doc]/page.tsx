import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import type { ReactNode } from 'react'
import { alternates, asLang, t } from '@/lib/i18n'
import { isLegalDoc, legalText } from '@/lib/legal'

export async function generateMetadata(props: {
  params: Promise<{ lang: string; doc: string }>
}): Promise<Metadata> {
  const { lang, doc } = await props.params
  if (!isLegalDoc(doc)) return {}
  return {
    title: t(asLang(lang)).legal[doc],
    alternates: alternates(asLang(lang), `/legal/${doc}`),
  }
}

/** Paragraphs, "## " headings and "- " lists; see lib/legal.ts. */
function blocks(text: string): ReactNode[] {
  return text.split(/\n\s*\n/).map((raw) => {
    const block = raw.trim()
    const lines = block.split('\n').map((l) => l.trim())
    if (block.startsWith('## ')) {
      return (
        <h2 key={block} className="pt-4 text-xl font-semibold text-ink">
          {block.slice(3)}
        </h2>
      )
    }
    if (lines.every((l) => l.startsWith('- '))) {
      return (
        <ul key={block} className="list-disc space-y-1 pl-5">
          {lines.map((l) => (
            <li key={l}>{l.slice(2)}</li>
          ))}
        </ul>
      )
    }
    return <p key={block}>{lines.join(' ')}</p>
  })
}

export default async function Legal(props: { params: Promise<{ lang: string; doc: string }> }) {
  const { lang: raw, doc } = await props.params
  const lang = asLang(raw)
  if (!isLegalDoc(doc)) notFound()
  const text = legalText(lang, doc)
  if (!text) notFound()

  return (
    <article className="mx-auto max-w-3xl px-4 py-16">
      <h1 className="display text-4xl sm:text-5xl">{t(lang).legal[doc]}</h1>
      <div className="mt-8 space-y-4 leading-relaxed text-ink-soft">{blocks(text)}</div>
    </article>
  )
}
