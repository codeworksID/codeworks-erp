/**
 * DocumentPreviewModal — Interactive print & PDF preview modal.
 *
 * Renders any ERP document (Sales Invoice, Quote, Order, Vendor Bill, PO)
 * with the active template design, real transaction data, zooming controls,
 * and 1-click Print / Download PDF actions.
 *
 * Security: the preview iframe is `sandbox=""` + `srcDoc` (no scripts, no
 * same-origin access to the app). Printing and PDF export go through main
 * (`reports:print` / `reports:toPdf`), which renders the HTML in a hidden,
 * JS-disabled offscreen window.
 *
 * The template config is read from the DB on open (source of truth); the
 * localStorage cache only seeds the first paint.
 */

import { EmailButton } from '@renderer/components/mail/EmailButton'
import type { MailTarget } from '@renderer/components/mail/SendEmailDialog'
import { statusLabel } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import {
  fetchRemoteTemplateConfig,
  type InvoiceTemplateConfig,
  loadTemplateConfig,
  localizeTemplateConfig,
  resolveDocumentLocale,
} from '@renderer/lib/documentTemplateConfig'
import {
  type DocumentModel,
  documentSheetSize,
  generateDocumentHtml,
  printDocumentHtml,
} from '@renderer/lib/documentTemplateEngine'
import { formatMoney, useFormatLocale } from '@renderer/lib/format'
import { requestSettingsTab, useOptionalNavigate } from '@renderer/lib/navigation'
import { plainError } from '@renderer/lib/plainError'
import { Download, Maximize2, Palette, Printer, ZoomIn, ZoomOut } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useDocumentStrings } from './useDocumentStrings'

export interface DocumentPreviewModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  document: DocumentModel | null
  customConfig?: InvoiceTemplateConfig
  /** Adds an Email button; left out for documents that cannot be sent. */
  mailTarget?: Omit<MailTarget, 'documentNumber'> | undefined
}

export function DocumentPreviewModal({
  open,
  onOpenChange,
  document,
  customConfig,
  mailTarget,
}: DocumentPreviewModalProps) {
  const t = useT()
  const { locale: uiLocale } = useLocale()
  const { toast } = useOptionalToast() ?? {}
  // Optional: the modal also renders in isolated page tests without a router.
  const navigate = useOptionalNavigate()
  const locale = useFormatLocale()

  const [scale, setScale] = useState<number>(0.9)
  const [busy, setBusy] = useState(false)
  const [storedConfig, setStoredConfig] = useState<InvoiceTemplateConfig>(() =>
    loadTemplateConfig()
  )

  // Refresh from the DB every time the modal opens.
  useEffect(() => {
    if (!open || customConfig) return
    let cancelled = false
    void fetchRemoteTemplateConfig().then((cfg) => {
      if (!cancelled) setStoredConfig(cfg)
    })
    return () => {
      cancelled = true
    }
  }, [open, customConfig])

  const activeConfig = customConfig ?? storedConfig
  // The document may be printed in another language than the app UI.
  const docLocale = resolveDocumentLocale(activeConfig.localization?.language, uiLocale)
  const strings = useDocumentStrings(docLocale)
  const sheet = documentSheetSize(activeConfig.layout)

  const htmlContent = useMemo(() => {
    if (!document) return ''
    return generateDocumentHtml(
      document,
      localizeTemplateConfig(activeConfig, docLocale),
      strings,
      docLocale
    )
  }, [document, activeConfig, strings, docLocale])

  const handlePrint = async () => {
    if (!document || !htmlContent) return
    setBusy(true)
    try {
      const res = await printDocumentHtml(htmlContent, document.documentNumber)
      if (!res.ok && res.reason !== 'cancelled') {
        toast?.({
          title: t('doc.printFailed'),
          ...(res.message ? { description: plainError(res) } : {}),
          variant: 'destructive',
        })
      }
    } finally {
      setBusy(false)
    }
  }

  const handleDownloadPdf = async () => {
    if (!document || !htmlContent) return
    setBusy(true)
    try {
      const cleanNumber = document.documentNumber.replace(/[^a-zA-Z0-9_-]/g, '_')
      const res = await window.api.reportsToPdf({
        html: htmlContent,
        filename: `${document.kind}-${cleanNumber}`.slice(0, 120),
      })
      if (res.ok) {
        toast?.({ title: t('reports.pdfSaved'), description: res.path })
        return
      }
      const detail =
        res.reason === 'pdf_timeout'
          ? t('reports.pdfTimeoutDetail')
          : res.reason === 'no_printers'
            ? t('reports.pdfNoPrintersDetail')
            : t('reports.pdfErrorDetail')
      toast?.({
        title: t('reports.pdfUnavailable'),
        description: res.fallbackPath
          ? `${detail} ${t('reports.pdfHtmlSavedAt', { path: res.fallbackPath })}`
          : detail,
        variant: 'destructive',
      })
    } catch (err) {
      toast?.({
        title: t('reports.pdfUnavailable'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(false)
    }
  }

  const handleGoToDesigner = () => {
    if (!navigate) return
    onOpenChange(false)
    requestSettingsTab('docDesigner')
    navigate('settings')
  }

  if (!document) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl max-h-[92vh] flex flex-col p-0 gap-0 overflow-hidden bg-slate-900/95 border-slate-700 text-slate-100 shadow-2xl">
        {/* Header */}
        <DialogHeader className="py-3.5 pl-6 pr-14 border-b border-slate-700/80 bg-slate-950/70 flex flex-row items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/20 text-primary border border-primary/30">
              <Printer className="h-5 w-5" />
            </div>
            <div>
              <DialogTitle className="text-base font-semibold text-slate-100 flex items-center gap-2">
                <span>{t('doc.previewTitle', { number: document.documentNumber })}</span>
                <span className="text-xs font-normal px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                  {statusLabel(document.status, t)}
                </span>
              </DialogTitle>
              <p className="text-xs text-slate-400">
                {document.party.name} · {formatMoney(document.total, document.currencyCode, locale)}
              </p>
            </div>
          </div>

          {/* Zoom controls */}
          <div className="flex items-center gap-1.5 bg-slate-800/80 rounded-lg p-1 border border-slate-700">
            <Button
              aria-label={t('doc.zoomOut')}
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-slate-300 hover:text-white hover:bg-slate-700"
              onClick={() => setScale((s) => Math.max(0.5, s - 0.1))}
              title={t('doc.zoomOut')}
            >
              <ZoomOut className="h-4 w-4" />
            </Button>
            <span className="text-xs font-mono px-1.5 text-slate-300 select-none min-w-[42px] text-center">
              {Math.round(scale * 100)}%
            </span>
            <Button
              aria-label={t('doc.zoomIn')}
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-slate-300 hover:text-white hover:bg-slate-700"
              onClick={() => setScale((s) => Math.min(1.5, s + 0.1))}
              title={t('doc.zoomIn')}
            >
              <ZoomIn className="h-4 w-4" />
            </Button>
            <Button
              aria-label={t('doc.zoomReset')}
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-slate-300 hover:text-white hover:bg-slate-700"
              onClick={() => setScale(0.9)}
              title={t('doc.zoomReset')}
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </DialogHeader>

        {/* Paper Container Canvas */}
        <div className="flex-1 overflow-auto bg-slate-950/90 p-6 flex justify-center items-start">
          <div
            style={{
              transform: `scale(${scale})`,
              transformOrigin: 'top center',
              transition: 'transform 0.12s ease-out',
            }}
            className="rounded shadow-2xl bg-white transition-transform duration-100"
          >
            {/* Keyed by its HTML so the late template load gets a fresh frame
                (see the designer preview in InvoiceDesignerTab). */}
            <iframe
              key={htmlContent}
              title={t('doc.previewCanvas')}
              className="border-none rounded bg-white shadow-lg pointer-events-auto"
              style={{ width: sheet.width, height: sheet.height }}
              sandbox=""
              srcDoc={htmlContent}
              data-testid="document-preview-iframe"
            />
          </div>
        </div>

        {/* Footer actions */}
        <DialogFooter className="px-6 py-3.5 border-t border-slate-700/80 bg-slate-950/80 flex items-center justify-between sm:justify-between">
          <div className="flex items-center gap-2">
            {navigate && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleGoToDesigner}
                className="gap-1.5 border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700 hover:text-white"
                data-testid="document-preview-open-designer"
              >
                <Palette className="h-4 w-4 text-amber-400" />
                <span>{t('doc.editDesign')}</span>
              </Button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
              className="text-slate-300 hover:text-white hover:bg-slate-800"
            >
              {t('common.close')}
            </Button>
            {mailTarget && (
              <EmailButton
                target={{ ...mailTarget, documentNumber: document.documentNumber }}
                getHtml={() => htmlContent}
                disabled={busy || !htmlContent}
                className="border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700 hover:text-white"
              />
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void handleDownloadPdf()}
              className="gap-1.5 border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700 hover:text-white"
              data-testid="document-preview-pdf"
            >
              <Download className="h-4 w-4 text-sky-400" />
              <span>{t('doc.downloadPdf')}</span>
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={busy}
              onClick={() => void handlePrint()}
              className="gap-1.5 shadow-md font-semibold"
              data-testid="document-preview-print"
            >
              <Printer className="h-4 w-4" />
              <span>{t('doc.printNow')}</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
