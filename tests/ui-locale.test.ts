import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chromiumLang, readUiLocale, writeUiLocale } from '../src/main/ui-locale'
import { UI_LOCALES } from '../src/shared/locales'

describe('chromiumLang', () => {
  it('uses the saved UI locale', () => {
    expect(chromiumLang('id')).toBe('id-ID')
    expect(chromiumLang('en')).toBe('en-GB')
  })

  it('is English when nothing is saved, whatever the Windows region', () => {
    expect(chromiumLang(null)).toBe('en-GB')
  })
})

describe('readUiLocale / writeUiLocale', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('round-trips and ignores missing or bad files', () => {
    dir = mkdtempSync(join(tmpdir(), 'ui-locale-'))
    expect(readUiLocale(dir)).toBeNull()
    writeUiLocale(dir, 'en')
    expect(readUiLocale(dir)).toBe('en')
    writeFileSync(join(dir, 'ui-locale.json'), '{"locale":"ko"}')
    expect(readUiLocale(dir)).toBeNull()
    writeFileSync(join(dir, 'ui-locale.json'), 'not json')
    expect(readUiLocale(dir)).toBeNull()
  })
})

describe('chromiumLang for the added languages', () => {
  it('maps es, pt, fr and zh to one fixed regional tag each', () => {
    expect(chromiumLang('es')).toBe('es-ES')
    expect(chromiumLang('pt')).toBe('pt-BR')
    expect(chromiumLang('fr')).toBe('fr-FR')
    expect(chromiumLang('zh')).toBe('zh-CN')
    expect(chromiumLang('de')).toBe('de-DE')
    expect(chromiumLang('ja')).toBe('ja-JP')
    expect(chromiumLang('hi')).toBe('hi-IN')
  })

  it('keeps the same list in the Rust core', () => {
    const rust = readFileSync(join(__dirname, '../crates/erp-core/src/ui_locale.rs'), 'utf8')
    const list = /UI_LOCALES: \[&str; \d+\] = \[([^\]]*)\]/.exec(rust)?.[1] ?? ''
    expect([...list.matchAll(/"(\w+)"/g)].map((m) => m[1])).toEqual([...UI_LOCALES])
  })

  it('round-trips every supported locale through the file', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ui-locale-all-'))
    try {
      for (const locale of UI_LOCALES) {
        writeUiLocale(tmp, locale)
        expect(readUiLocale(tmp)).toBe(locale)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
