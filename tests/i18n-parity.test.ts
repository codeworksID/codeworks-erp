/**
 * i18n catalog parity (plan global-ready, design D9): every UI locale
 * in src/shared/locales.ts must expose the same keys (per base file, per
 * module file and merged), placeholders must match English, no value may
 * be empty, all but id and en must really be translated (at least 60 %
 * of values differ from English), and every literal `t('key')` used in
 * the renderer must resolve (a missing key renders the raw key string).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MESSAGES } from '../src/renderer/i18n/catalog'
import { UI_LOCALES } from '../src/shared/locales'

const LOCALES = UI_LOCALES
type Loc = (typeof LOCALES)[number]
const NEW_LOCALES = UI_LOCALES.filter((loc) => loc !== 'id' && loc !== 'en')

// Merged catalogs: base <locale>.json + every modules/*.<locale>.json.
const catalogs = MESSAGES as unknown as Partial<Record<Loc, Record<string, string>>>
const catalog = (loc: Loc): Record<string, string> => catalogs[loc] ?? {}
const en = catalog('en')
const id = catalog('id')
const I18N_DIR = join(__dirname, '..', 'src', 'renderer', 'i18n')
const MODULES_DIR = join(I18N_DIR, 'modules')

function readBase(loc: Loc): Record<string, string> | undefined {
  try {
    return JSON.parse(readFileSync(join(I18N_DIR, `${loc}.json`), 'utf8')) as Record<string, string>
  } catch {
    return undefined
  }
}

function readModuleFiles(): {
  file: string
  module: string
  locale: string
  dict: Record<string, string>
}[] {
  let names: string[] = []
  try {
    names = readdirSync(MODULES_DIR)
  } catch {
    return []
  }
  return names
    .filter((n) => n.endsWith('.json'))
    .map((file) => {
      const m = /^(.+)\.([a-z]{2})\.json$/.exec(file)
      return {
        file,
        module: m?.[1] ?? '',
        locale: m?.[2] ?? '',
        dict: JSON.parse(readFileSync(join(MODULES_DIR, file), 'utf8')) as Record<string, string>,
      }
    })
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort()
}

describe('i18n catalogs', () => {
  it('en and id have identical key sets', () => {
    const enKeys = Object.keys(en).sort()
    const idKeys = Object.keys(id).sort()
    expect(enKeys.filter((k) => !(k in id))).toEqual([])
    expect(idKeys.filter((k) => !(k in en))).toEqual([])
  })

  it.each(LOCALES)('the merged %s catalog has exactly the English key set', (loc) => {
    const dict = catalogs[loc]
    expect(dict, `MESSAGES.${loc} missing`).toBeDefined()
    expect(Object.keys(dict ?? {}).sort()).toEqual(Object.keys(en).sort())
  })

  it.each(LOCALES)('the base file %s.json has exactly the en.json key set', (loc) => {
    const base = readBase(loc)
    expect(base, `${loc}.json missing`).toBeDefined()
    expect(Object.keys(base ?? {}).sort()).toEqual(Object.keys(readBase('en') ?? {}).sort())
  })

  it('placeholders match between en and id', () => {
    const mismatched = Object.keys(en).filter(
      (k) =>
        id[k] !== undefined && placeholders(en[k] ?? '').join() !== placeholders(id[k] ?? '').join()
    )
    expect(mismatched).toEqual([])
  })

  it.each(LOCALES)('placeholders in %s match English', (loc) => {
    const dict = catalog(loc)
    const mismatched = Object.keys(en).filter(
      (k) =>
        dict[k] !== undefined &&
        placeholders(en[k] ?? '').join() !== placeholders(dict[k] ?? '').join()
    )
    expect(mismatched).toEqual([])
  })

  it('no empty translations', () => {
    expect(Object.keys(en).filter((k) => !en[k]?.trim())).toEqual([])
    expect(Object.keys(id).filter((k) => !id[k]?.trim())).toEqual([])
  })

  it.each(LOCALES)('no empty values in %s', (loc) => {
    const dict = catalog(loc)
    expect(Object.keys(dict).length).toBeGreaterThan(0)
    expect(
      Object.keys(dict).filter((k) => typeof dict[k] !== 'string' || !dict[k]?.trim())
    ).toEqual([])
  })

  it.each(NEW_LOCALES)(
    '%s is translated: at least 60 percent of values differ from English',
    (loc) => {
      const dict = catalog(loc)
      const keys = Object.keys(en)
      const differing = keys.filter((k) => dict[k] !== undefined && dict[k] !== en[k]).length
      expect(keys.length).toBeGreaterThan(0)
      expect(differing / keys.length).toBeGreaterThanOrEqual(0.6)
    }
  )

  it('every literal t("key") / *Key: "key" used in the renderer exists', () => {
    const root = join(__dirname, '..', 'src', 'renderer')
    const missing = new Set<string>()
    for (const file of walk(root)) {
      const src = readFileSync(file, 'utf8')
      for (const m of src.matchAll(/\bt\(\s*['"]([A-Za-z0-9_.]+)['"]/g)) {
        const key = m[1] ?? ''
        if (!(key in en)) missing.add(`${key} (${file.slice(root.length + 1)})`)
      }
      for (const m of src.matchAll(/(?:labelKey|descriptionKey):\s*'([A-Za-z0-9_.]+)'/g)) {
        const key = m[1] ?? ''
        if (!(key in en)) missing.add(`${key} (${file.slice(root.length + 1)})`)
      }
    }
    expect([...missing]).toEqual([])
  })

  it('module files are named <module>.<locale>.json and every module has all locales with equal keys', () => {
    const files = readModuleFiles()
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      expect([...LOCALES], `bad module file name ${f.file}`).toContain(f.locale)
    }
    const byModule = new Map<string, Map<string, Record<string, string>>>()
    for (const f of files) {
      const m = byModule.get(f.module) ?? new Map<string, Record<string, string>>()
      m.set(f.locale, f.dict)
      byModule.set(f.module, m)
    }
    for (const [module, locales] of byModule) {
      const enDict = locales.get('en')
      expect(enDict, `${module}.en.json missing`).toBeDefined()
      for (const loc of LOCALES) {
        const dict = locales.get(loc)
        expect(dict, `${module}.${loc}.json missing`).toBeDefined()
        expect(Object.keys(dict ?? {}).sort(), `${module} en/${loc} key mismatch`).toEqual(
          Object.keys(enDict ?? {}).sort()
        )
      }
    }
  })

  it('no key is defined by two different module files', () => {
    const owner = new Map<string, string>()
    const clashes: string[] = []
    for (const f of readModuleFiles()) {
      for (const key of Object.keys(f.dict)) {
        const prev = owner.get(`${f.locale}:${key}`)
        if (prev && prev !== f.module) clashes.push(`${key} (${prev} vs ${f.module})`)
        owner.set(`${f.locale}:${key}`, f.module)
      }
    }
    expect(clashes).toEqual([])
  })

  it('module dictionaries are merged into the runtime catalogs', () => {
    for (const f of readModuleFiles()) {
      const dict = catalog(f.locale as Loc)
      for (const [key, value] of Object.entries(f.dict)) {
        expect(dict[key], `${f.file}: ${key}`).toBe(value)
      }
    }
  })

  it('includes the keys added for documents and sequences', () => {
    for (const key of [
      'common.view',
      'sales.soNumber',
      'sales.taxAmount',
      'sales.quantity',
      'purchasing.items',
      'purchasing.selectItem',
      'doc.editDesign',
      'docDesigner.saveTemplate',
      'settings.numbering.reset.yearly',
    ]) {
      for (const loc of LOCALES) expect(catalog(loc)[key], `${loc} ${key}`).toBeTruthy()
    }
  })
})
