import type { Metadata } from 'next'
import { alternates, asLang, t } from '@/lib/i18n'
import { SOURCE_PUBLISHED, supportContacts } from '@/lib/site'

export async function generateMetadata(props: {
  params: Promise<{ lang: string }>
}): Promise<Metadata> {
  const lang = asLang((await props.params).lang)
  return { title: t(lang).nav.faq, alternates: alternates(lang, '/faq') }
}

export default async function Faq(props: { params: Promise<{ lang: string }> }) {
  const d = t(asLang((await props.params).lang)).faq
  const email = supportContacts().email
  // Problems go to GitHub once the project is public, before that to the support address.
  const report = SOURCE_PUBLISHED
    ? d.report.issue
    : email && d.report.email.replace('{email}', email)
  const items = report ? [...d.items, { q: d.report.q, a: report }] : d.items

  return (
    <div className="mx-auto max-w-6xl px-4 pt-16 sm:pt-24">
      <h1 className="display max-w-3xl text-5xl sm:text-6xl">{d.title}</h1>
      <div className="mt-12 max-w-3xl divide-y divide-line border-y border-line">
        {items.map((item) => (
          <details key={item.q} className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-lg font-semibold">
              {item.q}
              <span className="text-xl text-muted transition group-open:rotate-45" aria-hidden>
                +
              </span>
            </summary>
            <p className="-mt-2 pb-5 text-muted">{item.a}</p>
          </details>
        ))}
      </div>
    </div>
  )
}
