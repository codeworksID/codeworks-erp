/**
 * Reports — hidden, locked-down BrowserWindow used to render renderer-built
 * HTML for `reports:toPdf` and `reports:print`.
 *
 * Why a dedicated window: `webContents.printToPDF` / `print` render
 * whatever the webContents is showing. Calling them on the app window
 * prints the ERP UI, not the document. Instead the HTML is written to a
 * private temp file and loaded into an offscreen window that:
 *   - is never shown (`show: false`),
 *   - runs sandboxed with context isolation, no preload, and JavaScript
 *     disabled (the document is static HTML + inline CSS + data: images),
 *   - lives in an in-memory session partition (nothing persisted),
 *   - may load only the temp file itself and `data:` URLs — every other
 *     request (http(s), other file:// paths, devtools, etc.) is cancelled,
 *     navigation and window.open are denied, permissions are refused.
 *
 * The window and the temp file are destroyed after every job.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, session, shell } from 'electron'
import type { PrintCapableWebContents } from './pdf'

/** In-memory partition (no `persist:` prefix) shared by all offscreen jobs. */
export const OFFSCREEN_PARTITION = 'reports-offscreen'

/** File URLs of temp documents currently being rendered. */
const allowedFileUrls = new Set<string>()
let sessionConfigured = false

/**
 * Pure request filter: only `data:` URLs and the exact temp-file URLs
 * registered for an in-flight job may load.
 */
export function isAllowedOffscreenUrl(url: string, allowed: ReadonlySet<string>): boolean {
  if (url.startsWith('data:')) return true
  return allowed.has(url)
}

function configureSession(): void {
  const ses = session.fromPartition(OFFSCREEN_PARTITION, { cache: false })
  if (!sessionConfigured) {
    ses.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isAllowedOffscreenUrl(details.url, allowedFileUrls) })
    })
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    sessionConfigured = true
  }
}

export interface OffscreenDocument {
  webContents: PrintCapableWebContents & Pick<Electron.WebContents, 'print'>
  dispose: () => void
}

/**
 * Load `html` into a fresh hidden window and resolve once
 * `did-finish-load` fired. The caller MUST call `dispose()`.
 */
export async function openOffscreenDocument(html: string): Promise<OffscreenDocument> {
  configureSession()
  const dir = mkdtempSync(join(tmpdir(), 'erp-print-'))
  const filePath = join(dir, `${randomUUID()}.html`)
  writeFileSync(filePath, html, 'utf8')
  const fileUrl = pathToFileURL(filePath).href
  allowedFileUrls.add(fileUrl)

  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: {
      partition: OFFSCREEN_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      webSecurity: true,
      spellcheck: false,
      devTools: false,
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('will-redirect', (event) => event.preventDefault())

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    allowedFileUrls.delete(fileUrl)
    if (!win.isDestroyed()) win.destroy()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best effort — the OS temp cleaner reclaims leftovers.
    }
  }

  try {
    // loadURL resolves on did-finish-load and rejects on did-fail-load.
    await win.loadURL(fileUrl)
  } catch (err) {
    dispose()
    throw err
  }
  return { webContents: win.webContents, dispose }
}

/**
 * Open the OS print dialog for `html` using the offscreen window.
 * Resolves with Electron's print callback result.
 */
export async function printHtmlOffscreen(
  html: string,
  open: (html: string) => Promise<OffscreenDocument> = openOffscreenDocument
): Promise<{ success: boolean; failureReason: string }> {
  const doc = await open(html)
  try {
    return await new Promise((resolve) => {
      doc.webContents.print({ silent: false, printBackground: true }, (success, failureReason) =>
        resolve({ success, failureReason })
      )
    })
  } finally {
    doc.dispose()
  }
}

/** Folder for PDFs handed to the system viewer; files older than a day are pruned. */
const SYSTEM_PRINT_DIR = 'erp-print-jobs'
const SYSTEM_PRINT_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** File-name-safe version of a document title ("INV-017/2026" → "INV-017-2026"). */
export function printFileName(title: string | undefined, now: number = Date.now()): string {
  const base = (title ?? 'document')
    .replace(/[^A-Za-z0-9 _.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-. ]+|[-. ]+$/g, '')
    .slice(0, 80)
  return `${base || 'document'}-${now}.pdf`
}

function pruneOldPrintJobs(dir: string, now: number): void {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      try {
        if (now - statSync(p).mtimeMs > SYSTEM_PRINT_MAX_AGE_MS) rmSync(p, { force: true })
      } catch {
        // In use by the viewer, or already gone.
      }
    }
  } catch {
    // Folder does not exist yet.
  }
}

/**
 * Print through the operating system instead of Electron's dialog: render
 * the document to a PDF and open it in the user's default PDF app (Edge,
 * Acrobat, Preview…), where they print with the system's own dialog,
 * printer settings and preview. The PDF stays in a temp folder for a day.
 */
export async function printHtmlViaSystemViewer(
  html: string,
  title: string | undefined,
  open: (html: string) => Promise<OffscreenDocument> = openOffscreenDocument,
  openPath: (path: string) => Promise<string> = (p) => shell.openPath(p)
): Promise<{ success: boolean; failureReason: string; external: true }> {
  const doc = await open(html)
  let pdf: Buffer
  try {
    pdf = await doc.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      preferCSSPageSize: true,
    })
  } finally {
    doc.dispose()
  }
  const now = Date.now()
  const dir = join(tmpdir(), SYSTEM_PRINT_DIR)
  mkdirSync(dir, { recursive: true })
  pruneOldPrintJobs(dir, now)
  const filePath = join(dir, printFileName(title, now))
  writeFileSync(filePath, pdf)
  const error = await openPath(filePath)
  return error
    ? { success: false, failureReason: error, external: true }
    : { success: true, failureReason: '', external: true }
}
