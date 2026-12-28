/**
 * The UI language main needs before the window exists.
 *
 * Native <input type=date> pickers follow Chromium's `--lang`, which has
 * to be set before `app.whenReady()`. The renderer keeps its language in
 * localStorage, which main can't read at that point, so the renderer
 * mirrors it here (`app:setUiLocale`) and the next launch picks it up.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isUiLocale, LOCALE_TAGS, type UiLocale } from '../shared/locales'

export { isUiLocale, type UiLocale }

const FILE = 'ui-locale.json'

export function readUiLocale(userDataDir: string): UiLocale | null {
  try {
    const parsed = JSON.parse(readFileSync(join(userDataDir, FILE), 'utf8')) as { locale?: unknown }
    return isUiLocale(parsed.locale) ? parsed.locale : null
  } catch {
    return null
  }
}

export function writeUiLocale(userDataDir: string, locale: UiLocale): void {
  writeFileSync(join(userDataDir, FILE), JSON.stringify({ locale }), 'utf8')
}

/**
 * Chromium language for a UI locale, so the pickers speak the app's
 * language. English uses en-GB (day/month/year); on Windows with an English
 * region, Blink writes the date the way that region does (en-US:
 * month/day/year), still in English.
 *
 * With nothing saved yet (first launch) the app is in English.
 */
export function chromiumLang(locale: UiLocale | null): string {
  const resolved = locale ?? 'en'
  return resolved === 'en' ? 'en-GB' : LOCALE_TAGS[resolved]
}
