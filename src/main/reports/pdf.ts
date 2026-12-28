/**
 * Reports — main-process PDF rendering (plan todo 23).
 *
 * The ReportToolbar renderer component builds a printable HTML table
 * from the current list page's rows + columns and asks main to render
 * it as a PDF via `webContents.printToPDF`. Main owns printToPDF
 * because the Electron API is main-process-only.
 *
 * Failure model:
 *   - `pdf_timeout` — `printToPDF` did not resolve inside the wall-clock
 *     window. Treats a real-world hang (stuck rendering service) as
 *     recoverable: the HTML fallback is written and surfaced.
 *   - `no_printers` — `printToPDF` rejected (printer-related error).
 *     Same HTML fallback so the user can open it in a browser.
 *   - `error` — catch-all reserved for the handler layer (e.g. the
 *     offscreen document failed to load); `renderToPdf` itself maps rejections to
 *     `no_printers` with the original message attached.
 *
 * Timeout is injectable so the unit test uses 50ms instead of 30s.
 * No Electron imports here — vitest calls this directly with a
 * `printToPDF` stub.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ReportsToPdfResponse } from '../../shared/ipc'
import { companyExportsDir } from '../db/company-context'
import { openOffscreenDocument } from './offscreen'

/** Subset of Electron's webContents.printToPDF we actually use. */
export interface PrintCapableWebContents {
  printToPDF(options: {
    printBackground?: boolean
    pageSize?: 'A4' | 'A3' | 'Legal' | 'Letter' | 'Tabloid'
    /** Use the document's CSS `@page` size/orientation when it declares one. */
    preferCSSPageSize?: boolean
  }): Promise<Buffer>
}

export interface RenderToPdfDeps {
  /**
   * The webContents to render the PDF from. The IPC handler passes the
   * hidden offscreen window that loaded the request's HTML (see
   * `offscreen.ts`) — never the app window; tests pass a fake whose
   * `printToPDF` returns either a Buffer, hangs, or rejects.
   */
  webContents: PrintCapableWebContents
  /**
   * Absolute path to the app's userData directory. The handler resolves
   * it via `app.getPath('userData')`; tests pass a `mkdtemp` temp dir.
   */
  userDataPath: string
}

export interface RenderToPdfInput {
  html: string
  filename: string
  /** Optional — defaults to 30_000. Tests inject 50ms. */
  timeoutMs?: number
}

/**
 * Sentinel resolved by the timeout branch of `Promise.race` so the
 * success branch narrows to `Buffer` without an unchecked cast.
 */
const PDF_TIMEOUT = Symbol('pdf_timeout')

/**
 * Render a printable HTML string into a PDF written to
 * `userData/exports/{filename}.pdf`. On timeout / rejection, write the
 * HTML to `userData/exports/{filename}.html` and return a failure
 * envelope carrying `fallbackPath` for the renderer's Toast.
 */
export async function renderToPdf(
  input: RenderToPdfInput,
  deps: RenderToPdfDeps
): Promise<ReportsToPdfResponse> {
  const timeoutMs = input.timeoutMs ?? 30_000
  const dir = companyExportsDir(deps.userDataPath)
  const pdfPath = join(dir, `${input.filename}.pdf`)
  const htmlPath = join(dir, `${input.filename}.html`)

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<typeof PDF_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(PDF_TIMEOUT), timeoutMs)
  })

  try {
    const race = await Promise.race([
      deps.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        preferCSSPageSize: true,
      }),
      timeoutPromise,
    ])

    if (race === PDF_TIMEOUT) {
      const fallbackPath = writeHtmlFallback(htmlPath, input.html)
      return {
        ok: false,
        reason: 'pdf_timeout',
        fallbackPath,
        message: `printToPDF did not resolve within ${timeoutMs}ms`,
      }
    }

    mkdirSync(dir, { recursive: true })
    writeFileSync(pdfPath, race)
    return { ok: true, path: pdfPath }
  } catch (err) {
    const fallbackPath = writeHtmlFallback(htmlPath, input.html)
    return {
      ok: false,
      reason: 'no_printers',
      fallbackPath,
      message: err instanceof Error ? err.message : String(err),
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Render `html` in a hidden offscreen window and return the PDF bytes
 * (used by the mail seam). Times out after 30 s and always disposes the
 * document.
 */
export async function renderHtmlToPdfBytes(html: string): Promise<Buffer> {
  const timeoutMs = 30_000
  const doc = await openOffscreenDocument(html)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<typeof PDF_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(PDF_TIMEOUT), timeoutMs)
  })

  try {
    const race = await Promise.race([
      doc.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        preferCSSPageSize: true,
      }),
      timeoutPromise,
    ])
    if (race === PDF_TIMEOUT) {
      throw new Error(`printToPDF did not resolve within ${timeoutMs}ms`)
    }
    return race
  } finally {
    if (timer) clearTimeout(timer)
    doc.dispose()
  }
}

/**
 * Write the printable HTML to `userData/exports/{filename}.html` and
 * return the absolute path. The renderer surfaces this path in a Toast
 * so the user can open the file and print it themselves.
 */
function writeHtmlFallback(htmlPath: string, html: string): string {
  mkdirSync(dirname(htmlPath), { recursive: true })
  writeFileSync(htmlPath, html, 'utf8')
  return htmlPath
}
