/** The request and response shapes of `reports:toPdf` and `reports:print`. */
import { describe, expect, it } from 'vitest'
import { ipcChannels, validateIpcArgs, validateIpcResponse } from '../src/shared/ipc'

describe('reports:toPdf IPC contract', () => {
  it('registers the channel with matching request + response schemas', () => {
    const def = ipcChannels['reports:toPdf']
    expect(def).toBeDefined()
    expect(def?.channel).toBe('reports:toPdf')
    expect(typeof def?.description).toBe('string')
    expect(def?.description.length).toBeGreaterThan(0)
  })

  it('accepts a minimal valid request', () => {
    const result = validateIpcArgs('reports:toPdf', {
      html: '<html></html>',
      filename: 'report-2026-01-01',
    })
    expect(result.ok).toBe(true)
  })

  it('rejects an empty html string', () => {
    const result = validateIpcArgs('reports:toPdf', {
      html: '',
      filename: 'report',
    })
    expect(result.ok).toBe(false)
  })

  it('rejects a filename with path separators (escape hatch against path traversal)', () => {
    const result = validateIpcArgs('reports:toPdf', {
      html: '<html></html>',
      filename: '../etc/passwd',
    })
    expect(result.ok).toBe(false)
  })

  it('accepts the toolbar default filename format `{tableId}-{yyyymmdd-hhmm}`', () => {
    const result = validateIpcArgs('reports:toPdf', {
      html: '<html></html>',
      filename: 'customers-20260905-2307',
    })
    expect(result.ok).toBe(true)
  })

  it('accepts a failure envelope that carries no fallbackPath (optional field)', () => {
    const bad = { ok: false as const, reason: 'error' as const }
    const result = validateIpcResponse('reports:toPdf', bad)
    expect(result.ok).toBe(true)
  })

  it('rejects a response whose failure reason is unknown (defensive sweep)', () => {
    const bad = {
      ok: false as const,
      reason: 'weird_reason',
      fallbackPath: '/x/y.html',
    }
    const result = validateIpcResponse('reports:toPdf', bad)
    expect(result.ok).toBe(false)
  })

  it('accepts a success response envelope', () => {
    const good = {
      ok: true as const,
      path: '/var/data/exports/list.pdf',
    }
    const result = validateIpcResponse('reports:toPdf', good)
    expect(result.ok).toBe(true)
  })
})

describe('reports:print IPC contract', () => {
  it('registers reports:print with a 2MB html cap', () => {
    expect(ipcChannels['reports:print']).toBeDefined()
    expect(validateIpcArgs('reports:print', { html: '<html></html>' }).ok).toBe(true)
    expect(validateIpcArgs('reports:print', { html: 'x'.repeat(2_000_001) }).ok).toBe(false)
    expect(validateIpcResponse('reports:print', { ok: false, reason: 'cancelled' }).ok).toBe(true)
  })
})
