/**
 * Reports IPC handler — Electron-aware adapter for `reports:toPdf` and
 * `reports:print`.
 *
 * The pure `renderToPdf` in `src/main/reports/pdf.ts` does the PDF
 * orchestration; this module supplies the Electron dependencies
 * (`app.getPath('userData')` and a hidden, locked-down offscreen window
 * that renders the request's HTML — see `src/main/reports/offscreen.ts`)
 * and translates the schema-level request into the call.
 *
 * Earlier versions printed the focused app window, which produced a PDF
 * of the ERP UI rather than the document. The offscreen opener is
 * injected so tests can drive the handler without booting Electron.
 */
import { app } from 'electron'
import type {
  ReportsPrintRequest,
  ReportsPrintResponse,
  ReportsToPdfRequest,
  ReportsToPdfResponse,
} from '../../shared/ipc'
import {
  openOffscreenDocument,
  printHtmlOffscreen,
  printHtmlViaSystemViewer,
} from '../reports/offscreen'
import { type PrintCapableWebContents, renderToPdf } from '../reports/pdf'

/** A loaded offscreen document that can be printed to PDF, then disposed. */
export interface RenderableDocument {
  webContents: PrintCapableWebContents
  dispose: () => void
}

export interface HandleReportsToPdfDeps {
  /** Resolves to the absolute path under which the exports live. */
  userDataPath: string
  /**
   * Loads the HTML into an isolated offscreen renderer. Production
   * passes `openOffscreenDocument`; tests pass a fake.
   */
  openDocument: (html: string) => Promise<RenderableDocument>
  /** Optional — defaults to 30s inside `renderToPdf`. */
  timeoutMs?: number
}

/**
 * Handle a renderer-side `reports:toPdf` invocation.
 *
 * If the offscreen window cannot be created/loaded, return a
 * `{ ok: false, reason: 'error', message }` envelope so the renderer
 * can show a Toast instead of crashing.
 */
export async function handleReportsToPdf(
  request: ReportsToPdfRequest,
  deps: HandleReportsToPdfDeps
): Promise<ReportsToPdfResponse> {
  let doc: RenderableDocument
  try {
    doc = await deps.openDocument(request.html)
  } catch (err) {
    return {
      ok: false,
      reason: 'error',
      message: `Could not load document for printToPDF: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  try {
    return await renderToPdf(
      {
        html: request.html,
        filename: request.filename,
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      },
      { webContents: doc.webContents, userDataPath: deps.userDataPath }
    )
  } finally {
    doc.dispose()
  }
}

export interface HandleReportsPrintDeps {
  print: (
    html: string,
    title?: string
  ) => Promise<{ success: boolean; failureReason: string; external?: boolean }>
}

/**
 * Handle `reports:print`: open the OS print dialog for the given HTML
 * via the offscreen window. A user cancel is reported as `cancelled`
 * so the renderer can stay quiet about it.
 */
export async function handleReportsPrint(
  request: ReportsPrintRequest,
  deps: HandleReportsPrintDeps
): Promise<ReportsPrintResponse> {
  try {
    const result = await deps.print(request.html, request.title)
    if (result.success) return result.external ? { ok: true, openedExternally: true } : { ok: true }
    const cancelled = /cancel/i.test(result.failureReason)
    return {
      ok: false,
      reason: cancelled ? 'cancelled' : 'error',
      ...(result.failureReason ? { message: result.failureReason } : {}),
    }
  } catch (err) {
    return { ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) }
  }
}

/** Production offscreen opener. */
export const defaultOpenDocument = openOffscreenDocument

export type PrintMethod = 'system' | 'dialog'

/**
 * The print method to use: the user's `print.method` setting, else the
 * platform default — macOS: Electron's print() already is the native
 * print sheet; Windows / Linux: Electron only offers a legacy dialog, so
 * the document opens as a PDF in the system's PDF app instead.
 */
export function resolvePrintMethod(
  setting: string | null | undefined,
  platform: NodeJS.Platform = process.platform
): PrintMethod {
  if (setting === 'system' || setting === 'dialog') return setting
  return platform === 'darwin' ? 'dialog' : 'system'
}

/** Production print implementation for the chosen method. */
export const defaultPrintHtml = (html: string, title?: string, method?: PrintMethod) =>
  (method ?? resolvePrintMethod(null)) === 'dialog'
    ? printHtmlOffscreen(html)
    : printHtmlViaSystemViewer(html, title)

/**
 * Default `userDataPath` resolver for production wiring. Resolves via
 * Electron's `app.getPath('userData')` so packaged builds land the
 * exports under the OS-appropriate per-user directory.
 */
export function defaultUserDataPath(): string {
  return app.getPath('userData')
}
