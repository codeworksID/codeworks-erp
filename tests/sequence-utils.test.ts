import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AVAILABLE_VARIABLES,
  formatDocumentCode,
  peekNextCode,
  SEQUENCE_META,
  SEQUENCE_TYPES,
  validateSequencePattern,
} from '../src/renderer/lib/sequenceUtils'
import * as shared from '../src/shared/sequenceFormat'

type W = { api?: Record<string, unknown> }

describe('sequenceUtils (renderer preview only — main allocates)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })
  afterEach(() => {
    delete (window as unknown as W).api
  })

  it('re-exports the shared formatter instead of duplicating it', () => {
    expect(formatDocumentCode).toBe(shared.formatDocumentCode)
    expect(validateSequencePattern).toBe(shared.validateSequencePattern)
  })

  it('formats pattern with numbers and zero padding', () => {
    expect(formatDocumentCode('CUST-[0-999]', 1)).toBe('CUST-001')
    expect(formatDocumentCode('CUST-[0-999]', 42)).toBe('CUST-042')
    expect(formatDocumentCode('SUP-[0-9999]', 5)).toBe('SUP-0005')
    // Grows past the width instead of wrapping.
    expect(formatDocumentCode('CUST-[0-999]', 1234)).toBe('CUST-1234')
  })

  it('formats pattern with date tokens', () => {
    const d = new Date(2026, 8, 9)
    expect(formatDocumentCode('INV/[YYYY]/[MM]/[0-999]', 7, d)).toBe('INV/2026/09/007')
  })

  it('rejects patterns without exactly one counter token', () => {
    expect(validateSequencePattern('CUST-[YYYY]')).not.toBeNull()
    expect(validateSequencePattern('A-[0-999]-[0-999]')).not.toBeNull()
    expect(validateSequencePattern('')).not.toBeNull()
    expect(validateSequencePattern('CUST-[0-999]')).toBeNull()
  })

  it('has display metadata for every sequence type and i18n-keyed variable chips', () => {
    for (const type of SEQUENCE_TYPES) {
      expect(SEQUENCE_META[type].labelKey).toMatch(/^sequence\./)
    }
    expect(AVAILABLE_VARIABLES.every((v) => v.labelKey.startsWith('sequence.var.'))).toBe(true)
  })

  it('peekNextCode asks main without consuming and never touches localStorage', async () => {
    const peekSequence = vi.fn(async () => ({ ok: true as const, code: 'CUST-007' }))
    ;(window as unknown as W).api = { peekSequence }
    await expect(peekNextCode('customer')).resolves.toBe('CUST-007')
    expect(peekSequence).toHaveBeenCalledWith({ type: 'customer' })
    expect(window.localStorage.length).toBe(0)
  })

  it('peekNextCode returns null when main fails or the API is missing', async () => {
    ;(window as unknown as W).api = {
      peekSequence: vi.fn(async () => {
        throw new Error('boom')
      }),
    }
    await expect(peekNextCode('supplier')).resolves.toBeNull()
    ;(window as unknown as W).api = {}
    await expect(peekNextCode('supplier')).resolves.toBeNull()
  })
})
