/// <reference types="vite/client" />
/**
 * catalog — builds the per-locale message catalogs.
 *
 * Base catalogs are `en.json` / `id.json` plus one translated file per
 * other language in `src/shared/locales.ts`. On top of them we auto-merge
 * every per-module dictionary in `./modules/*.{en,id}.json` (e.g.
 * `modules/sales.en.json` + `modules/sales.id.json`). Each feature team
 * owns its own module files, so parallel work never fights over the big
 * base JSON files.
 *
 * Merge order: base first, then module files sorted by path; a module
 * key overrides a base key with the same id. Two DIFFERENT modules
 * defining the same key is a bug — the parity test fails on it.
 *
 * `import.meta.glob` is resolved at build time by Vite (and by Vitest),
 * so adding a module file needs no code change here.
 */
import type { UiLocale } from '@shared/locales'
import deMessages from './de.json'
import enMessages from './en.json'
import esMessages from './es.json'
import frMessages from './fr.json'
import hiMessages from './hi.json'
import idMessages from './id.json'
import jaMessages from './ja.json'
import ptMessages from './pt.json'
import zhMessages from './zh.json'

export type MessageCatalog = Record<string, string>
export type CatalogLocale = UiLocale

/** path → dictionary for every module file, e.g. "./modules/sales.en.json". */
export const MODULE_FILES: Readonly<Record<string, MessageCatalog>> =
  import.meta.glob<MessageCatalog>('./modules/*.json', { eager: true, import: 'default' })

/** Module name + locale parsed from a module path ("./modules/sales.en.json" → sales/en). */
export function parseModulePath(path: string): { module: string; locale: string } | null {
  const m = /([^/\\]+)\.([a-z]{2})\.json$/.exec(path)
  return m ? { module: m[1] ?? '', locale: m[2] ?? '' } : null
}

/**
 * Pure merge used by the provider (and by tests with synthetic inputs):
 * base catalog, then every module file for `locale`, sorted by path.
 */
export function buildCatalog(
  base: MessageCatalog,
  modules: Readonly<Record<string, MessageCatalog>>,
  locale: CatalogLocale
): MessageCatalog {
  const out: MessageCatalog = { ...base }
  for (const path of Object.keys(modules).sort()) {
    if (parseModulePath(path)?.locale !== locale) continue
    Object.assign(out, modules[path])
  }
  return out
}

/** The merged catalogs the app actually uses. */
export const MESSAGES: Readonly<Record<CatalogLocale, MessageCatalog>> = {
  id: buildCatalog(idMessages as MessageCatalog, MODULE_FILES, 'id'),
  en: buildCatalog(enMessages as MessageCatalog, MODULE_FILES, 'en'),
  es: buildCatalog(esMessages as MessageCatalog, MODULE_FILES, 'es'),
  pt: buildCatalog(ptMessages as MessageCatalog, MODULE_FILES, 'pt'),
  fr: buildCatalog(frMessages as MessageCatalog, MODULE_FILES, 'fr'),
  de: buildCatalog(deMessages as MessageCatalog, MODULE_FILES, 'de'),
  zh: buildCatalog(zhMessages as MessageCatalog, MODULE_FILES, 'zh'),
  ja: buildCatalog(jaMessages as MessageCatalog, MODULE_FILES, 'ja'),
  hi: buildCatalog(hiMessages as MessageCatalog, MODULE_FILES, 'hi'),
}
