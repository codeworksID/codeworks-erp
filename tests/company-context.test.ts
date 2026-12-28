/**
 * `runInCompany` nests, survives awaits and throws, and is off outside a call.
 */
import { describe, expect, it } from 'vitest'
import { companyExportsDir, currentCompanyId, runInCompany } from '../src/main/db/company-context'

describe('company context', () => {
  it('has no company outside a call', () => {
    expect(currentCompanyId()).toBeUndefined()
  })

  it('gives the inner call its own company and the outer one back', () => {
    runInCompany(2, () => {
      expect(runInCompany(3, () => currentCompanyId())).toBe(3)
      expect(currentCompanyId()).toBe(2)
      expect(() =>
        runInCompany(3, () => {
          throw new Error('stop')
        })
      ).toThrow('stop')
      expect(currentCompanyId()).toBe(2)
    })
    expect(currentCompanyId()).toBeUndefined()
  })

  it('keeps two overlapping calls apart across awaits', async () => {
    const call = (id: number) =>
      runInCompany(id, async () => {
        await new Promise((r) => setTimeout(r, 5))
        return currentCompanyId()
      })
    expect(await Promise.all([call(2), call(3)])).toEqual([2, 3])
  })

  it('keeps the exports of company 1 where they were, and gives others a folder', () => {
    const at = (id: number) => runInCompany(id, () => companyExportsDir('data')).split(/[\\/]/)
    expect(at(1)).toEqual(['data', 'exports'])
    expect(at(2)).toEqual(['data', 'exports', 'company-2'])
  })
})
