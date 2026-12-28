/**
 * Tests for the hidden offscreen print window (src/main/reports/offscreen.ts).
 *
 * Electron is mocked: we assert the BrowserWindow is created hidden,
 * sandboxed, JS-disabled, preload-free and on an in-memory partition;
 * that only the temp file + data: URLs pass the request filter; that
 * navigation/window.open are denied; and that dispose() destroys the
 * window and removes the temp file.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  windows: [] as Array<{
    options: Record<string, unknown>
    loadedUrl?: string
    destroyed: boolean
    handlers: Record<string, (e: { preventDefault: () => void }) => void>
    openHandler?: () => unknown
  }>,
  beforeRequest: undefined as
    | undefined
    | ((d: { url: string }, cb: (r: { cancel: boolean }) => void) => void),
  partitions: [] as string[],
}))

vi.mock('electron', () => {
  class BrowserWindow {
    rec: (typeof state.windows)[number]
    webContents: Record<string, unknown>
    constructor(options: Record<string, unknown>) {
      this.rec = { options, destroyed: false, handlers: {} }
      state.windows.push(this.rec)
      const rec = this.rec
      this.webContents = {
        setWindowOpenHandler: (fn: () => unknown) => {
          rec.openHandler = fn
        },
        on: (evt: string, fn: (e: { preventDefault: () => void }) => void) => {
          rec.handlers[evt] = fn
        },
        printToPDF: async () => Buffer.from('%PDF'),
        print: (_o: unknown, cb: (s: boolean, r: string) => void) => cb(true, ''),
      }
    }
    async loadURL(url: string) {
      this.rec.loadedUrl = url
    }
    isDestroyed() {
      return this.rec.destroyed
    }
    destroy() {
      this.rec.destroyed = true
    }
  }
  const session = {
    fromPartition: (p: string) => {
      state.partitions.push(p)
      return {
        webRequest: {
          onBeforeRequest: (fn: typeof state.beforeRequest) => {
            state.beforeRequest = fn
          },
        },
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
      }
    },
  }
  return { BrowserWindow, session, default: { BrowserWindow, session } }
})

import { handleReportsPrint } from '../src/main/ipc/reports-handler'
import {
  isAllowedOffscreenUrl,
  OFFSCREEN_PARTITION,
  openOffscreenDocument,
  printFileName,
  printHtmlOffscreen,
  printHtmlViaSystemViewer,
} from '../src/main/reports/offscreen'

function filter(url: string): boolean {
  let cancel = true
  state.beforeRequest?.({ url }, (r) => {
    cancel = r.cancel
  })
  return !cancel
}

describe('offscreen document window', () => {
  beforeEach(() => {
    state.windows.length = 0
  })

  it('creates a hidden, sandboxed, JS-disabled window on an in-memory partition', async () => {
    const doc = await openOffscreenDocument('<html><body>Invoice</body></html>')
    const win = state.windows[0]
    expect(win).toBeDefined()
    const prefs = win?.options.webPreferences as Record<string, unknown>
    expect(win?.options.show).toBe(false)
    expect(prefs.sandbox).toBe(true)
    expect(prefs.contextIsolation).toBe(true)
    expect(prefs.javascript).toBe(false)
    expect(prefs.preload).toBeUndefined()
    expect(prefs.partition).toBe(OFFSCREEN_PARTITION)
    expect(OFFSCREEN_PARTITION.startsWith('persist:')).toBe(false)
    // HTML was written to a temp file and loaded from it.
    const url = win?.loadedUrl ?? ''
    expect(url.startsWith('file:')).toBe(true)
    expect(readFileSync(fileURLToPath(url), 'utf8')).toContain('Invoice')
    doc.dispose()
  })

  it('blocks every request except the temp file and data: URLs', async () => {
    const doc = await openOffscreenDocument('<html></html>')
    const url = state.windows[0]?.loadedUrl ?? ''
    expect(filter(url)).toBe(true)
    expect(filter('data:image/png;base64,AAAA')).toBe(true)
    expect(filter('https://evil.example/x.png')).toBe(false)
    expect(filter('file:///C:/Windows/win.ini')).toBe(false)
    doc.dispose()
    // After dispose the temp file URL is no longer allowed either.
    expect(filter(url)).toBe(false)
  })

  it('denies navigation and window.open', async () => {
    const doc = await openOffscreenDocument('<html></html>')
    const win = state.windows[0]
    const prevent = vi.fn()
    win?.handlers['will-navigate']?.({ preventDefault: prevent })
    expect(prevent).toHaveBeenCalled()
    expect(win?.openHandler?.()).toEqual({ action: 'deny' })
    doc.dispose()
  })

  it('dispose destroys the window and deletes the temp file', async () => {
    const doc = await openOffscreenDocument('<html></html>')
    const win = state.windows[0]
    const path = fileURLToPath(win?.loadedUrl ?? '')
    expect(existsSync(path)).toBe(true)
    doc.dispose()
    expect(win?.destroyed).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  it('printHtmlOffscreen prints and always disposes', async () => {
    const res = await printHtmlOffscreen('<html></html>')
    expect(res.success).toBe(true)
    expect(state.windows[0]?.destroyed).toBe(true)
  })

  it('isAllowedOffscreenUrl is a strict allow-list', () => {
    const allowed = new Set(['file:///tmp/a.html'])
    expect(isAllowedOffscreenUrl('file:///tmp/a.html', allowed)).toBe(true)
    expect(isAllowedOffscreenUrl('file:///tmp/b.html', allowed)).toBe(false)
    expect(isAllowedOffscreenUrl('http://localhost/', allowed)).toBe(false)
  })
})

describe('printing through the system PDF app', () => {
  it('makes a safe, unique file name from the document title', () => {
    expect(printFileName('INV-017/2026', 42)).toBe('INV-017-2026-42.pdf')
    expect(printFileName('../../etc/passwd', 1)).toBe('etc-passwd-1.pdf')
    expect(printFileName(undefined, 7)).toBe('document-7.pdf')
    expect(printFileName('///', 7)).toBe('document-7.pdf')
  })

  it('renders a PDF (CSS page size honoured), writes it and opens it', async () => {
    const printToPDF = vi.fn(async () => Buffer.from('%PDF-1.7'))
    const dispose = vi.fn()
    const opened: string[] = []
    const res = await printHtmlViaSystemViewer(
      '<p>x</p>',
      'INV 1',
      async () => ({ webContents: { printToPDF } as never, dispose }),
      async (p) => {
        opened.push(p)
        return ''
      }
    )
    expect(res).toEqual({ success: true, failureReason: '', external: true })
    expect(printToPDF).toHaveBeenCalledWith(expect.objectContaining({ preferCSSPageSize: true }))
    expect(dispose).toHaveBeenCalled()
    expect(opened[0]).toMatch(/INV 1-\d+\.pdf$/)
    expect(existsSync(opened[0] as string)).toBe(true)
    expect(readFileSync(opened[0] as string, 'utf8')).toBe('%PDF-1.7')
  })

  it('reports a failure when no app can open the PDF', async () => {
    const res = await printHtmlViaSystemViewer(
      '<p>x</p>',
      't',
      async () => ({
        webContents: { printToPDF: async () => Buffer.from('%PDF') } as never,
        dispose: () => {},
      }),
      async () => 'No application is associated with the specified file'
    )
    expect(res.success).toBe(false)
    const handled = await handleReportsPrint({ html: '<p>x</p>' }, { print: async () => res })
    expect(handled).toMatchObject({ ok: false, reason: 'error' })
  })

  it('the IPC handler says when the document was opened externally', async () => {
    const res = await handleReportsPrint(
      { html: '<p>x</p>', title: 'T' },
      {
        print: async (_html, title) => ({
          success: title === 'T',
          failureReason: '',
          external: true,
        }),
      }
    )
    expect(res).toEqual({ ok: true, openedExternally: true })
    const native = await handleReportsPrint(
      { html: '<p>x</p>' },
      { print: async () => ({ success: true, failureReason: '' }) }
    )
    expect(native).toEqual({ ok: true })
  })
})
