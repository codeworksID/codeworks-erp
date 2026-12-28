/**
 * i18n infra: ICU plural/select in t(), legacy {var} interpolation, and
 * per-module dictionary merging (modules/*.{en,id}.json).
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { buildCatalog, MESSAGES, MODULE_FILES, parseModulePath } from '../src/renderer/i18n/catalog'
import { LocaleProvider, translate, useT } from '../src/renderer/i18n/LocaleProvider'

describe('translate() — ICU', () => {
  const cat = {
    rows: '{count, plural, =0 {No entries} =1 {1 entry} other {# entries}}',
    who: '{gender, select, male {He} female {She} other {They}} paid {amount}',
    plain: 'Retry in {minutes} minutes',
    apostrophe: "Don't lose {thing}",
  }

  it('plural', () => {
    expect(translate(cat, 'en-US', 'rows', { count: 0 })).toBe('No entries')
    expect(translate(cat, 'en-US', 'rows', { count: 1 })).toBe('1 entry')
    expect(translate(cat, 'en-US', 'rows', { count: 1234 })).toBe('1,234 entries')
    expect(translate(cat, 'id-ID', 'rows', { count: 1234 })).toBe('1.234 entries')
  })

  it('select + nested plain variable', () => {
    expect(translate(cat, 'en-US', 'who', { gender: 'female', amount: 'Rp 5' })).toBe(
      'She paid Rp 5'
    )
  })

  it('plain {var} messages keep the cheap path (apostrophes untouched)', () => {
    expect(translate(cat, 'en-US', 'plain', { minutes: 7 })).toBe('Retry in 7 minutes')
    expect(translate(cat, 'en-US', 'apostrophe', { thing: 'data' })).toBe("Don't lose data")
    expect(translate(cat, 'en-US', 'plain')).toBe('Retry in {minutes} minutes')
  })

  it('missing key returns the key; missing plural var does not throw', () => {
    expect(translate(cat, 'en-US', 'nope')).toBe('nope')
    expect(() => translate(cat, 'en-US', 'rows')).not.toThrow()
  })

  it('auditLog.totalRows renders through useT (was raw ICU before)', () => {
    function P() {
      const t = useT()
      return <span data-testid="x">{t('auditLog.totalRows', { count: 3 })}</span>
    }
    render(
      <LocaleProvider initialLocale="id">
        <P />
      </LocaleProvider>
    )
    expect(screen.getByTestId('x')).toHaveTextContent('3 entri')
  })
})

describe('module dictionaries', () => {
  it('parseModulePath', () => {
    expect(parseModulePath('./modules/sales.en.json')).toEqual({ module: 'sales', locale: 'en' })
    expect(parseModulePath('./modules/bad.json')).toBeNull()
  })

  it('buildCatalog merges matching-locale modules over the base, sorted by path', () => {
    const base = { a: 'base-a', b: 'base-b' }
    const modules = {
      './modules/z.en.json': { b: 'z-b' },
      './modules/a.en.json': { b: 'a-b', c: 'a-c' },
      './modules/a.id.json': { c: 'id-c' },
    }
    expect(buildCatalog(base, modules, 'en')).toEqual({ a: 'base-a', b: 'z-b', c: 'a-c' })
    expect(buildCatalog(base, modules, 'id')).toEqual({ a: 'base-a', b: 'base-b', c: 'id-c' })
    // base not mutated
    expect(base).toEqual({ a: 'base-a', b: 'base-b' })
  })

  it('import.meta.glob picks up the real module files', () => {
    expect(Object.keys(MODULE_FILES).some((p) => p.endsWith('ui.en.json'))).toBe(true)
    expect(MESSAGES.id['status.partial']).toBe('Sebagian Dibayar')
    expect(MESSAGES.id['status.overdue']).toBe('Jatuh Tempo')
    expect(MESSAGES.en['status.partial']).toBe('Partially Paid')
    // base keys still present
    expect(MESSAGES.id['common.save']).toBe('Simpan')
  })
})
