/**
 * Every language the app speaks, once. Main, the renderer, the settings
 * screens and the document templates all read this list; the Rust core keeps
 * its own copy in `crates/erp-core/src/ui_locale.rs` (checked by a test).
 *
 * To add one: a line here and there, `<code>.json` for the base texts and
 * each module in `src/renderer/i18n`, and the document defaults in
 * `documentTemplateConfig.ts`.
 */
export const UI_LOCALES = ['en', 'id', 'es', 'pt', 'fr', 'de', 'zh', 'ja', 'hi'] as const

export type UiLocale = (typeof UI_LOCALES)[number]

/** Each language's name in that language. */
export const LOCALE_NAMES: Readonly<Record<UiLocale, string>> = {
  en: 'English',
  id: 'Bahasa Indonesia',
  es: 'Español',
  pt: 'Português (Brasil)',
  fr: 'Français',
  de: 'Deutsch',
  zh: '简体中文',
  ja: '日本語',
  hi: 'हिन्दी',
}

/** BCP 47 tag per language: Intl, `<html lang>` and the default formats. */
export const LOCALE_TAGS: Readonly<Record<UiLocale, string>> = {
  en: 'en-US',
  id: 'id-ID',
  es: 'es-ES',
  pt: 'pt-BR',
  fr: 'fr-FR',
  de: 'de-DE',
  zh: 'zh-CN',
  ja: 'ja-JP',
  hi: 'hi-IN',
}

/** True for a value that names one of the supported languages. */
export function isUiLocale(value: unknown): value is UiLocale {
  return typeof value === 'string' && (UI_LOCALES as readonly string[]).includes(value)
}
