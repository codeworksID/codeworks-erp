/**
 * Tests for the main-process PDF rendering seam (plan todo 23).
 *
 * Exercises `renderToPdf` from `src/main/reports/pdf.ts` and the
 * Electron-aware handler from `src/main/ipc/reports-handler.ts`.
 *
 * Plan-mandated cases:
 *   (a) success: `printToPDF` returns a buffer → main writes the PDF
 *       to `userData/exports/{filename}.pdf` and returns `{ ok: true, path }`.
 *   (b) timeout: a `printToPDF` that hangs longer than the injected
 *       timeout → main returns `{ ok: false, reason: 'pdf_timeout' }`
 *       AND writes the HTML fallback so the renderer can show a Toast.
 *   (c) no printers: a `printToPDF` that rejects → main returns
 *       `{ ok: false, reason: 'no_printers' }` AND writes the HTML
 *       fallback.
 *
 * Plus the handler-level no-window branch (`handleReportsToPdf` when
 * the focus lookup returns null) and the IPC contract test that the
 * `reports:toPdf` channel is registered with matching schemas.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleReportsPrint, handleReportsToPdf } from '../src/main/ipc/reports-handler'
import {
  type PrintCapableWebContents,
  type RenderToPdfDeps,
  renderToPdf,
} from '../src/main/reports/pdf'
import { ipcChannels, validateIpcArgs, validateIpcResponse } from '../src/shared/ipc'

function buildWebContents(behavior: 'ok' | 'hang' | 'reject'): PrintCapableWebContents {
  if (behavior === 'ok') {
    return {
      printToPDF: () => Promise.resolve(Buffer.from('%PDF-1.4 fake pdf bytes')),
    }
  }
  if (behavior === 'hang') {
    // Resolves after 10s — well past the 50ms test timeout.
    return {
      printToPDF: () =>
        new Promise<Buffer>((resolve) => {
          setTimeout(() => resolve(Buffer.from('should not be used')), 10_000)
        }),
    }
  }
  return {
    printToPDF: () => Promise.reject(new Error('no printers configured on this machine')),
  }
}

describe('renderToPdf (main-process PDF seam — todo 23)', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-render-pdf-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('(a) writes a PDF and returns { ok: true, path } on a happy printToPDF', async () => {
    const deps: RenderToPdfDeps = {
      webContents: buildWebContents('ok'),
      userDataPath: tmpDir,
    }
    const result = await renderToPdf(
      { html: '<html><body>hi</body></html>', filename: 'list-20260101' },
      deps
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.path).toBe(join(tmpDir, 'exports', 'list-20260101.pdf'))
    expect(existsSync(result.path)).toBe(true)
    expect(readFileSync(result.path).toString('utf8')).toContain('%PDF-1.4')
  })

  it('(b) returns pdf_timeout + writes HTML fallback when printToPDF hangs past timeoutMs', async () => {
    const deps: RenderToPdfDeps = {
      webContents: buildWebContents('hang'),
      userDataPath: tmpDir,
    }
    const result = await renderToPdf(
      { html: '<html><body>fallback</body></html>', filename: 'list-hang', timeoutMs: 50 },
      deps
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('pdf_timeout')
    expect(result.fallbackPath).toBe(join(tmpDir, 'exports', 'list-hang.html'))
    expect(existsSync(result.fallbackPath ?? '')).toBe(true)
    expect(readFileSync(result.fallbackPath ?? '', 'utf8')).toContain('fallback')
  })

  it('(c) returns no_printers + writes HTML fallback when printToPDF rejects', async () => {
    const deps: RenderToPdfDeps = {
      webContents: buildWebContents('reject'),
      userDataPath: tmpDir,
    }
    const result = await renderToPdf(
      { html: '<html><body>fallback</body></html>', filename: 'list-reject' },
      deps
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('no_printers')
    expect(result.fallbackPath).toBe(join(tmpDir, 'exports', 'list-reject.html'))
    expect(existsSync(result.fallbackPath ?? '')).toBe(true)
    expect(readFileSync(result.fallbackPath ?? '', 'utf8')).toContain('fallback')
    // The original error message must come along for debugging.
    expect(result.message).toMatch(/no printers/i)
  })
})

describe('handleReportsToPdf (Electron-free adapter — todo 23)', () => {
  const dispose = vi.fn()
  beforeEach(() => dispose.mockClear())

  it('returns ok:true + writes the PDF when webContents is available', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'erp-handle-ok-'))
    try {
      const result = await handleReportsToPdf(
        { html: '<html>pdf</html>', filename: 'sheet-ok' },
        {
          userDataPath: tmpDir,
          openDocument: async () => ({ webContents: buildWebContents('ok'), dispose }),
        }
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.path).toBe(join(tmpDir, 'exports', 'sheet-ok.pdf'))
      expect(existsSync(result.path)).toBe(true)
      // The offscreen window is always torn down after the job.
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns ok:false with reason=error when the offscreen document fails to load', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'erp-handle-nowin-'))
    try {
      const result = await handleReportsToPdf(
        { html: '<html>pdf</html>', filename: 'sheet-nowin' },
        {
          userDataPath: tmpDir,
          openDocument: async () => {
            throw new Error('load failed')
          },
        }
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.reason).toBe('error')
      expect(result.message).toMatch(/could not load document/i)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('propagates the no_printers branch through to the handler envelope', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'erp-handle-reject-'))
    try {
      const result = await handleReportsToPdf(
        { html: '<html>x</html>', filename: 'sheet-reject' },
        {
          userDataPath: tmpDir,
          openDocument: async () => ({ webContents: buildWebContents('reject'), dispose }),
        }
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.reason).toBe('no_printers')
      expect(result.fallbackPath).toBe(join(tmpDir, 'exports', 'sheet-reject.html'))
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('reports:toPdf IPC contract (todo 23)', () => {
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

describe('handleReportsPrint', () => {
  it('returns ok:true when the print job succeeds', async () => {
    const res = await handleReportsPrint(
      { html: '<html>x</html>' },
      { print: async () => ({ success: true, failureReason: '' }) }
    )
    expect(res).toEqual({ ok: true })
  })

  it('maps a user cancel to reason=cancelled', async () => {
    const res = await handleReportsPrint(
      { html: '<html>x</html>' },
      { print: async () => ({ success: false, failureReason: 'cancelled' }) }
    )
    expect(res).toMatchObject({ ok: false, reason: 'cancelled' })
  })

  it('maps a thrown error to reason=error', async () => {
    const res = await handleReportsPrint(
      { html: '<html>x</html>' },
      {
        print: async () => {
          throw new Error('boom')
        },
      }
    )
    expect(res).toMatchObject({ ok: false, reason: 'error', message: 'boom' })
  })

  it('registers reports:print with a 2MB html cap', () => {
    expect(ipcChannels['reports:print']).toBeDefined()
    expect(validateIpcArgs('reports:print', { html: '<html></html>' }).ok).toBe(true)
    expect(validateIpcArgs('reports:print', { html: 'x'.repeat(2_000_001) }).ok).toBe(false)
    expect(validateIpcResponse('reports:print', { ok: false, reason: 'cancelled' }).ok).toBe(true)
  })
})
