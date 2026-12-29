/**
 * Every feature is available on every install: no licence, no tier and
 * no add-ons. Things that used to be paid (service items, the module
 * picker, the document designer, every module) simply work.
 */
import { describe, expect, it } from 'vitest'
import { enabledModules, parseDisabledModules, SELECTABLE_MODULE_IDS } from '../src/shared/modules'

describe('no paid features', () => {
  it('every module is on by default; the picker hides only what it names', () => {
    expect([...enabledModules({ disabled: [] })].sort()).toEqual([...SELECTABLE_MODULE_IDS].sort())
    expect([...SELECTABLE_MODULE_IDS].sort()).toEqual([
      'accounting',
      'assets',
      'bank',
      'construction',
      'crm',
      'hr',
      'inventory',
      'manufacturing',
      'payroll',
      'pos',
      'projects',
      'purchasing',
      'reports',
      'sales',
    ])
    const on = enabledModules({ disabled: ['purchasing', 'assets'] })
    expect(on.has('purchasing')).toBe(false)
    expect(on.has('assets')).toBe(false)
    expect(on.has('pos') && on.has('accounting') && on.has('payroll')).toBe(true)
  })

  it('an existing modules.disabled choice is still read; unknown ids are dropped', () => {
    expect(parseDisabledModules('["pos","nope","sales","pos"]')).toEqual(['pos', 'sales'])
    expect(parseDisabledModules('not json')).toEqual([])
    expect(parseDisabledModules(null)).toEqual([])
  })
})
