import { en } from './dict/en'
import { id } from './dict/id'

export const LANGS = ['en', 'id'] as const
export type Lang = (typeof LANGS)[number]
export type Dict = typeof id

export function isLang(v: string): v is Lang {
  return (LANGS as readonly string[]).includes(v)
}

export function asLang(v: string | undefined | null): Lang {
  return v && isLang(v) ? v : 'en'
}

export function t(lang: Lang): Dict {
  return lang === 'en' ? en : id
}

/** Canonical and language links of a page; `path` is what follows `/id` or `/en`. */
export function alternates(lang: Lang, path = '') {
  return {
    canonical: `/${lang}${path}`,
    languages: { en: `/en${path}`, id: `/id${path}`, 'x-default': `/en${path}` },
  }
}
