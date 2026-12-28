/**
 * InvoiceDesignerTab — Visual PDF Maker & Document Template Customizer.
 *
 * Provides a split-screen workbench:
 *   - Left column: Full controls for logo upload, company branding, color theme,
 *     typography, bank accounts, terms, signatures, and document labels.
 *   - Right column: Real-time live A4 canvas preview with zoom controls.
 *   - Header toolbar: Quick save, test print, reset to defaults, and sample switch.
 *
 * Persistence: the DB (`settings` key `doc_template_config`) is the source
 * of truth. The cached config seeds the first paint; the remote value
 * replaces it only while the user has not edited anything yet (dirty
 * flag), so a slow fetch can never overwrite in-progress edits. Saves are
 * validated against the shared zod schema and errors are surfaced.
 *
 * Uploaded logos/stamps are re-encoded and downscaled (max 600px,
 * ~300KB) so printed documents stay under the 2MB print payload cap.
 * The live preview iframe is `sandbox=""` + `srcDoc` (no scripts).
 */

import { useDocumentStrings } from '@renderer/components/document/useDocumentStrings'
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import {
  applyCompanyProfile,
  COLOR_PALETTE,
  DEFAULT_TEMPLATE_CONFIG,
  type DocLayoutSectionId,
  type DocumentLanguageSetting,
  type DocumentLayoutConfig,
  type DocumentLayoutTheme,
  type DocumentLocale,
  defaultDocumentLayout,
  fetchCompanyProfile,
  fetchRemoteTemplateConfig,
  type InvoiceTemplateConfig,
  type LogoPosition,
  type LogoSize,
  loadTemplateConfig,
  localizeTemplateConfig,
  resolveDocumentLocale,
  saveTemplateConfig,
  THEME_PRESETS,
} from '@renderer/lib/documentTemplateConfig'
import {
  type DocumentKind,
  documentSheetSize,
  generateDocumentHtml,
  getSampleDocument,
  printDocumentHtml,
} from '@renderer/lib/documentTemplateEngine'
import { resizeImageFile } from '@renderer/lib/imageResize'
import { plainError } from '@renderer/lib/plainError'
import { isSafeHexColor } from '@shared/documentTemplateSchema'
import { LOCALE_NAMES, UI_LOCALES } from '@shared/locales'
import {
  ArrowDown,
  ArrowUp,
  Building2,
  Check,
  CreditCard,
  FileSignature,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Languages,
  LayoutTemplate,
  Maximize2,
  Paintbrush,
  Palette,
  Printer,
  RotateCcw,
  Save,
  Trash2,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/** i18n keys for the theme preset names (THEME_PRESETS[].label is the English fallback). */
const THEME_NAME_KEY: Record<DocumentLayoutTheme, string> = {
  modern: 'docDesigner.themeName.modern',
  corporate: 'docDesigner.themeName.corporate',
  emerald: 'docDesigner.themeName.emerald',
  amber: 'docDesigner.themeName.amber',
  classic: 'docDesigner.themeName.classic',
}

/** i18n keys for the movable layout blocks (literal keys keep the parity test honest). */
const BLOCK_NAME_KEY: Record<DocLayoutSectionId, string> = {
  header: 'docDesigner.layout.block.header',
  parties: 'docDesigner.layout.block.parties',
  items: 'docDesigner.layout.block.items',
  summary: 'docDesigner.layout.block.summary',
  signatures: 'docDesigner.layout.block.signatures',
  footer: 'docDesigner.layout.block.footer',
}

type HideableBlock = DocumentLayoutConfig['hidden'][number]

/**
 * Default wording (titles, labels, terms) follows the DOCUMENT language
 * (template setting, or the UI language when set to "same as app"); text
 * the business typed itself stays as typed.
 */
function localizeForDocument(
  cfg: InvoiceTemplateConfig,
  uiLocale: DocumentLocale
): InvoiceTemplateConfig {
  return localizeTemplateConfig(cfg, resolveDocumentLocale(cfg.localization?.language, uiLocale))
}

/** The preview's p-4 on both sides, at the largest text size (px). */
const CANVAS_PADDING = 48

export function InvoiceDesignerTab() {
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  const { locale } = useLocale()

  const [config, setConfig] = useState<InvoiceTemplateConfig>(() =>
    localizeForDocument(loadTemplateConfig(), locale)
  )
  const docLocale = resolveDocumentLocale(config.localization?.language, locale)
  const strings = useDocumentStrings(docLocale)
  const sheet = documentSheetSize(config.layout)
  const [selectedSampleKind, setSelectedSampleKind] = useState<DocumentKind>('sales_invoice')
  // null follows the window; a number is a zoom the user picked.
  const [zoom, setZoom] = useState<number | null>(null)
  const [canvas, setCanvas] = useState<{ width: number; height: number } | null>(null)
  const canvasRef = useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() =>
      setCanvas({ width: el.clientWidth, height: el.clientHeight })
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // The whole sheet when it stays readable, otherwise its full width.
  const fit = canvas
    ? Math.min(
        1.5,
        (canvas.width - CANVAS_PADDING) / sheet.width,
        Math.max(0.82, (canvas.height - CANVAS_PADDING) / sheet.height)
      )
    : 0.82
  const zoomScale = zoom ?? Math.max(0.3, fit)
  const [saving, setSaving] = useState<boolean>(false)
  const [confirmReset, setConfirmReset] = useState<boolean>(false)
  const [activeSection, setActiveSection] = useState<
    'branding' | 'theme' | 'layout' | 'labels' | 'payment' | 'terms' | 'signatures'
  >('branding')

  const logoInputRef = useRef<HTMLInputElement | null>(null)
  const stampInputRef = useRef<HTMLInputElement | null>(null)
  // Set on the first user edit; a late remote fetch must not clobber edits.
  const dirtyRef = useRef(false)

  /** All user edits go through here so the dirty flag is always set. */
  const updateConfig = useCallback((fn: (prev: InvoiceTemplateConfig) => InvoiceTemplateConfig) => {
    dirtyRef.current = true
    setConfig(fn)
  }, [])

  // Load from DB on mount (source of truth) unless the user already edited.
  useEffect(() => {
    let cancelled = false
    void fetchRemoteTemplateConfig().then((fresh) => {
      if (!cancelled && !dirtyRef.current) setConfig(localizeForDocument(fresh, locale))
    })
    return () => {
      cancelled = true
    }
  }, [locale])

  // Sample document
  const sampleDoc = useMemo(() => {
    return getSampleDocument(selectedSampleKind)
  }, [selectedSampleKind])

  // Generated HTML for preview
  const previewHtml = useMemo(() => {
    return generateDocumentHtml(
      sampleDoc,
      localizeTemplateConfig(config, docLocale),
      strings,
      docLocale
    )
  }, [sampleDoc, config, strings, docLocale])

  /** Change the document language and switch still-default wording with it. */
  const setDocumentLanguage = (language: DocumentLanguageSetting) =>
    updateConfig((prev) =>
      localizeForDocument({ ...prev, localization: { ...prev.localization, language } }, locale)
    )

  const setLayout = (patch: Partial<DocumentLayoutConfig>) =>
    updateConfig((prev) => ({ ...prev, layout: { ...prev.layout, ...patch } }))

  const moveBlock = (id: DocLayoutSectionId, delta: -1 | 1) =>
    updateConfig((prev) => {
      const sections = [...prev.layout.sections]
      const from = sections.indexOf(id)
      const to = from + delta
      if (from < 0 || to < 0 || to >= sections.length) return prev
      sections.splice(from, 1)
      sections.splice(to, 0, id)
      return { ...prev, layout: { ...prev.layout, sections } }
    })

  const setBlockVisible = (id: HideableBlock, visible: boolean) =>
    updateConfig((prev) => {
      const rest = prev.layout.hidden.filter((h) => h !== id)
      return { ...prev, layout: { ...prev.layout, hidden: visible ? rest : [...rest, id] } }
    })

  const handleResetLayout = () => {
    updateConfig((prev) => ({ ...prev, layout: defaultDocumentLayout() }))
    toast?.({ title: t('docDesigner.layout.resetDone') })
  }

  const handleImageFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
    apply: (dataUrl: string) => void,
    successKey: string
  ) => {
    const file = e.target.files?.[0]
    // Allow re-selecting the same file later.
    e.target.value = ''
    if (!file) return
    const res = await resizeImageFile(file)
    if (!res.ok) {
      toast?.({
        title:
          res.reason === 'unsupported_type'
            ? t('docDesigner.toast.unsupportedType')
            : res.reason === 'too_large'
              ? t('docDesigner.toast.tooLarge')
              : t('docDesigner.toast.decodeFailed'),
        description: t('docDesigner.toast.imageHint'),
        variant: 'destructive',
      })
      return
    }
    apply(res.dataUrl)
    toast?.({ title: t(successKey) })
  }

  // Handle Logo Upload (downscaled, re-encoded base64)
  const handleLogoFileChange = (e: React.ChangeEvent<HTMLInputElement>) =>
    void handleImageFile(
      e,
      (dataUrl) =>
        updateConfig((prev) => ({ ...prev, company: { ...prev.company, logoUrl: dataUrl } })),
      'docDesigner.toast.logoUploaded'
    )

  // Handle Stamp Upload
  const handleStampFileChange = (e: React.ChangeEvent<HTMLInputElement>) =>
    void handleImageFile(
      e,
      (dataUrl) =>
        updateConfig((prev) => ({
          ...prev,
          signatures: { ...prev.signatures, stampUrl: dataUrl },
        })),
      'docDesigner.toast.stampUploaded'
    )

  // Save changes
  const handleSave = async () => {
    setSaving(true)
    try {
      const res = await saveTemplateConfig(config)
      if (res.ok) {
        dirtyRef.current = false
        toast?.({
          title: t('docDesigner.toast.saved'),
          description: t('docDesigner.toast.savedDesc'),
        })
      } else {
        toast?.({
          title: t('docDesigner.toast.saveFailed'),
          description:
            res.reason === 'config too large' ? t('docDesigner.toast.configTooLarge') : res.reason,
          variant: 'destructive',
        })
      }
    } finally {
      setSaving(false)
    }
  }

  // Reset to default (two-step confirm; window.confirm is unreliable in Electron)
  const handleReset = () => {
    if (!confirmReset) {
      setConfirmReset(true)
      return
    }
    setConfirmReset(false)
    // The defaults carry no letterhead: re-fill it from the company profile.
    void fetchCompanyProfile().then((profile) => {
      const base = profile
        ? applyCompanyProfile(DEFAULT_TEMPLATE_CONFIG, profile)
        : DEFAULT_TEMPLATE_CONFIG
      updateConfig(() => localizeForDocument(base, locale))
      toast?.({ title: t('docDesigner.toast.reset') })
    })
  }

  // Test Print
  const handleTestPrint = async () => {
    const res = await printDocumentHtml(previewHtml, `Test-${config.labels.salesInvoiceTitle}`)
    if (!res.ok && res.reason !== 'cancelled') {
      toast?.({
        title: t('doc.printFailed'),
        ...(res.message ? { description: plainError(res) } : {}),
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="flex flex-col gap-4 h-[calc(100vh-9rem)] min-h-[34rem]">
      {/* Top action toolbar */}
      <Card className="py-2.5 px-4 shadow-sm bg-card border-border">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Palette className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold leading-tight flex items-center gap-2">
                <span>{t('docDesigner.title')}</span>
                <span className="text-[0.6875rem] font-medium px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                  {t('docDesigner.studioBadge')}
                </span>
              </h2>
              <p className="text-xs text-muted-foreground">{t('docDesigner.subtitle')}</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Select
              value={selectedSampleKind}
              onValueChange={(v) => setSelectedSampleKind(v as DocumentKind)}
            >
              <SelectTrigger
                aria-label={t('docDesigner.selectDocType')}
                className="h-8 text-xs w-52"
              >
                <SelectValue placeholder={t('docDesigner.selectDocType')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sales_invoice">{t('docDesigner.kind.salesInvoice')}</SelectItem>
                <SelectItem value="sales_quote">{t('docDesigner.kind.salesQuote')}</SelectItem>
                <SelectItem value="vendor_bill">{t('docDesigner.kind.vendorBill')}</SelectItem>
                <SelectItem value="purchase_order">
                  {t('docDesigner.kind.purchaseOrder')}
                </SelectItem>
              </SelectContent>
            </Select>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleTestPrint()}
              className="h-8 gap-1.5 text-xs"
            >
              <Printer className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{t('docDesigner.testPrint')}</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleReset}
              onBlur={() => setConfirmReset(false)}
              className="h-8 gap-1 text-xs text-muted-foreground hover:text-foreground"
              data-testid="doc-designer-reset"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{confirmReset ? t('docDesigner.confirmReset') : t('docDesigner.reset')}</span>
            </Button>

            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={saving}
              onClick={() => void handleSave()}
              data-testid="doc-designer-save"
              className="h-8 gap-1.5 text-xs font-semibold shadow-sm"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{saving ? t('common.saving') : t('docDesigner.saveTemplate')}</span>
            </Button>
          </div>
        </div>
      </Card>

      {/* Main Split Layout: Left Controls, Right Live Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 flex-1 min-h-0">
        {/* LEFT COLUMN: Customizer Controls */}
        <div className="lg:col-span-5 flex flex-col min-h-0 overflow-hidden bg-card border rounded-lg shadow-sm">
          {/* Section Navigation Tabs */}
          <div className="flex border-b overflow-x-auto p-1 bg-muted/40 gap-1 text-xs">
            <button
              type="button"
              onClick={() => setActiveSection('branding')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'branding'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Building2 className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.branding')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('theme')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'theme'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Paintbrush className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.theme')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('layout')}
              data-testid="doc-designer-tab-layout"
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'layout'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <LayoutTemplate className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.layout')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('labels')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'labels'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.labels')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('payment')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'payment'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <CreditCard className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.payment')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('signatures')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'signatures'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <FileSignature className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.signatures')}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('terms')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                activeSection === 'terms'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              <span>{t('docDesigner.section.terms')}</span>
            </button>
          </div>

          {/* Form Content Area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {/* 1. BRANDING & LOGO */}
            {activeSection === 'branding' && (
              <div className="space-y-4">
                {/* Logo Uploader */}
                <div className="rounded-lg border p-4 bg-muted/20 space-y-3">
                  <p className="leading-none text-xs font-semibold flex items-center gap-1.5">
                    <ImageIcon className="h-4 w-4 text-primary" />
                    <span>{t('docDesigner.logo')}</span>
                  </p>

                  <div className="flex items-center gap-4">
                    {config.company.logoUrl ? (
                      <div className="relative group rounded-md border p-2 bg-white flex items-center justify-center max-w-[140px] max-h-[80px]">
                        <img
                          src={config.company.logoUrl}
                          alt={t('docDesigner.logoAlt')}
                          className="max-h-[64px] max-w-[120px] object-contain"
                        />
                        <button
                          aria-label={t('docDesigner.removeLogo')}
                          type="button"
                          onClick={() =>
                            updateConfig((prev) => ({
                              ...prev,
                              company: { ...prev.company, logoUrl: null },
                            }))
                          }
                          className="absolute -top-2 -right-2 bg-destructive text-destructive-foreground rounded-full p-1 shadow hover:bg-destructive/90"
                          title={t('docDesigner.removeLogo')}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <div className="h-20 w-32 border-2 border-dashed rounded-md flex flex-col items-center justify-center text-muted-foreground bg-muted/40">
                        <ImageIcon className="h-6 w-6 mb-1 opacity-60" />
                        <span className="text-[0.6875rem]">{t('docDesigner.noLogo')}</span>
                      </div>
                    )}

                    <div className="flex-1 space-y-1.5">
                      <input
                        aria-label={t('docDesigner.chooseLogo')}
                        ref={logoInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        className="hidden"
                        onChange={handleLogoFileChange}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => logoInputRef.current?.click()}
                        className="gap-1.5 text-xs w-full"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        <span>{t('docDesigner.chooseLogo')}</span>
                      </Button>
                      <p className="text-[0.6875rem] text-muted-foreground">
                        {t('docDesigner.logoHint')}
                      </p>
                    </div>
                  </div>

                  {/* Logo alignment & size */}
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-logoPosition"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.logoPosition')}
                      </Label>
                      <Select
                        value={config.styling.logoPosition}
                        onValueChange={(v) =>
                          updateConfig((prev) => ({
                            ...prev,
                            styling: { ...prev.styling, logoPosition: v as LogoPosition },
                          }))
                        }
                      >
                        <SelectTrigger id="docd-logoPosition" className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="left">{t('docDesigner.logoPos.left')}</SelectItem>
                          <SelectItem value="center">{t('docDesigner.logoPos.center')}</SelectItem>
                          <SelectItem value="right">{t('docDesigner.logoPos.right')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-logoSize"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.logoSize')}
                      </Label>
                      <Select
                        value={config.styling.logoSize}
                        onValueChange={(v) =>
                          updateConfig((prev) => ({
                            ...prev,
                            styling: { ...prev.styling, logoSize: v as LogoSize },
                          }))
                        }
                      >
                        <SelectTrigger id="docd-logoSize" className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="sm">{t('docDesigner.logoSize.sm')}</SelectItem>
                          <SelectItem value="md">{t('docDesigner.logoSize.md')}</SelectItem>
                          <SelectItem value="lg">{t('docDesigner.logoSize.lg')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>

                {/* Company details */}
                <div className="space-y-3">
                  <div className="space-y-1">
                    <Label htmlFor="docd-companyName" className="text-xs">
                      {t('docDesigner.companyName')}
                    </Label>
                    <Input
                      id="docd-companyName"
                      value={config.company.name}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          company: { ...prev.company, name: e.target.value },
                        }))
                      }
                      placeholder={t('docDesigner.companyNamePh')}
                      className="h-8 text-xs"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="docd-tagline" className="text-xs">
                      {t('docDesigner.tagline')}
                    </Label>
                    <Input
                      id="docd-tagline"
                      value={config.company.tagline}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          company: { ...prev.company, tagline: e.target.value },
                        }))
                      }
                      placeholder={t('docDesigner.taglinePh')}
                      className="h-8 text-xs"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label htmlFor="docd-address1" className="text-xs">
                        {t('docDesigner.address1')}
                      </Label>
                      <Input
                        id="docd-address1"
                        value={config.company.addressLine1}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            company: { ...prev.company, addressLine1: e.target.value },
                          }))
                        }
                        placeholder={t('docDesigner.address1Ph')}
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="docd-address2" className="text-xs">
                        {t('docDesigner.address2')}
                      </Label>
                      <Input
                        id="docd-address2"
                        value={config.company.addressLine2}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            company: { ...prev.company, addressLine2: e.target.value },
                          }))
                        }
                        placeholder={t('docDesigner.address2Ph')}
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label htmlFor="docd-phone" className="text-xs">
                        {t('docDesigner.phone')}
                      </Label>
                      <Input
                        id="docd-phone"
                        value={config.company.phone}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            company: { ...prev.company, phone: e.target.value },
                          }))
                        }
                        placeholder="+62 21 555-0199"
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="docd-email" className="text-xs">
                        {t('docDesigner.email')}
                      </Label>
                      <Input
                        id="docd-email"
                        value={config.company.email}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            company: { ...prev.company, email: e.target.value },
                          }))
                        }
                        placeholder={t('docDesigner.emailPh')}
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label htmlFor="docd-website" className="text-xs">
                        {t('docDesigner.website')}
                      </Label>
                      <Input
                        id="docd-website"
                        value={config.company.website}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            company: { ...prev.company, website: e.target.value },
                          }))
                        }
                        placeholder={t('docDesigner.websitePh')}
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="docd-taxId" className="text-xs">
                        {t('docDesigner.taxId')}
                      </Label>
                      <Input
                        id="docd-taxId"
                        value={config.company.taxId}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            company: { ...prev.company, taxId: e.target.value },
                          }))
                        }
                        placeholder="01.234.567.8-012.000"
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 2. THEME & COLORS */}
            {activeSection === 'theme' && (
              <div className="space-y-4">
                {/* Theme presets */}
                <div className="space-y-2">
                  <p className="leading-none text-xs font-semibold">
                    {t('docDesigner.themePresets')}
                  </p>
                  <div className="grid grid-cols-1 gap-2">
                    {(Object.keys(THEME_PRESETS) as DocumentLayoutTheme[]).map((themeKey) => {
                      const preset = THEME_PRESETS[themeKey]
                      const isSelected = config.styling.theme === themeKey

                      return (
                        <button
                          key={themeKey}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() =>
                            updateConfig((prev) => ({
                              ...prev,
                              styling: {
                                ...prev.styling,
                                theme: themeKey,
                                primaryColor: preset.primaryColor,
                              },
                            }))
                          }
                          className={`w-full text-left p-3 rounded-lg border cursor-pointer transition-all flex items-center justify-between ${
                            isSelected
                              ? 'border-primary bg-primary/5 ring-1 ring-primary'
                              : 'hover:border-border/80 bg-card'
                          }`}
                        >
                          <span className="flex items-center gap-3">
                            <span
                              className="h-6 w-6 rounded-md shadow-xs flex-shrink-0"
                              style={{ backgroundColor: preset.primaryColor }}
                            />
                            <span>
                              <span className="block text-xs font-semibold">
                                {t(THEME_NAME_KEY[themeKey])}
                              </span>
                              <span className="block text-[0.6875rem] text-muted-foreground">
                                {t(preset.descriptionKey)}
                              </span>
                            </span>
                          </span>
                          {isSelected && <Check className="h-4 w-4 text-primary" />}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* Accent Color Palette */}
                <div className="space-y-2 pt-2">
                  <p className="leading-none text-xs font-semibold">
                    {t('docDesigner.accentColor')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {COLOR_PALETTE.map((c) => (
                      <button
                        aria-label={`${t('docDesigner.accentColor')} ${c}`}
                        key={c}
                        type="button"
                        onClick={() =>
                          updateConfig((prev) => ({
                            ...prev,
                            styling: { ...prev.styling, primaryColor: c },
                          }))
                        }
                        className={`h-7 w-7 rounded-full transition-transform flex items-center justify-center ${
                          config.styling.primaryColor === c
                            ? 'scale-110 ring-2 ring-offset-2 ring-primary'
                            : 'hover:scale-105'
                        }`}
                        style={{ backgroundColor: c }}
                      >
                        {config.styling.primaryColor === c && (
                          <Check className="h-3.5 w-3.5 text-white" />
                        )}
                      </button>
                    ))}
                    <div className="flex items-center gap-1.5 ml-2">
                      <input
                        aria-label={t('docDesigner.accentColor')}
                        type="color"
                        value={config.styling.primaryColor}
                        onChange={(e) => {
                          const value = e.target.value
                          if (!isSafeHexColor(value)) return
                          updateConfig((prev) => ({
                            ...prev,
                            styling: { ...prev.styling, primaryColor: value },
                          }))
                        }}
                        className="h-7 w-7 p-0.5 rounded cursor-pointer border"
                      />
                      <span className="text-xs font-mono uppercase text-muted-foreground">
                        {config.styling.primaryColor}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Typography font */}
                <div className="space-y-2 pt-2">
                  <Label htmlFor="docd-fontFamily" className="text-xs font-semibold">
                    {t('docDesigner.fontFamily')}
                  </Label>
                  <Select
                    value={config.styling.fontFamily}
                    onValueChange={(v) =>
                      updateConfig((prev) => ({
                        ...prev,
                        styling: { ...prev.styling, fontFamily: v as 'sans' | 'serif' | 'mono' },
                      }))
                    }
                  >
                    <SelectTrigger id="docd-fontFamily" className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="sans">{t('docDesigner.font.sans')}</SelectItem>
                      <SelectItem value="serif">{t('docDesigner.font.serif')}</SelectItem>
                      <SelectItem value="mono">{t('docDesigner.font.mono')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}

            {/* 2b. LAYOUT & PAGE SETUP */}
            {activeSection === 'layout' && (
              <div className="space-y-5" data-testid="doc-designer-layout">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="leading-none text-xs font-semibold">
                      {t('docDesigner.layout.blocks')}
                    </p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleResetLayout}
                      className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground"
                      data-testid="doc-designer-reset-layout"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{t('docDesigner.layout.reset')}</span>
                    </Button>
                  </div>
                  <p className="text-[0.6875rem] text-muted-foreground">
                    {t('docDesigner.layout.blocksHint')}
                  </p>
                  <ol className="space-y-1.5" aria-label={t('docDesigner.layout.blocks')}>
                    {config.layout.sections.map((id, idx) => {
                      const name = t(BLOCK_NAME_KEY[id])
                      const isHidden =
                        id !== 'items' && config.layout.hidden.includes(id as HideableBlock)
                      return (
                        <li
                          key={id}
                          data-testid={`doc-layout-block-${id}`}
                          className="flex items-center gap-2 rounded-md border bg-muted/20 px-2.5 py-1.5"
                        >
                          <span className="w-4 text-center text-[0.6875rem] font-mono text-muted-foreground">
                            {idx + 1}
                          </span>
                          <span
                            className={`flex-1 text-xs font-medium ${
                              isHidden ? 'text-muted-foreground line-through' : ''
                            }`}
                          >
                            {name}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            disabled={idx === 0}
                            onClick={() => moveBlock(id, -1)}
                            aria-label={t('docDesigner.layout.moveUp', { block: name })}
                            title={t('docDesigner.layout.moveUp', { block: name })}
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            disabled={idx === config.layout.sections.length - 1}
                            onClick={() => moveBlock(id, 1)}
                            aria-label={t('docDesigner.layout.moveDown', { block: name })}
                            title={t('docDesigner.layout.moveDown', { block: name })}
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </Button>
                          {id === 'items' ? (
                            <span className="w-16 text-right text-[0.6875rem] text-muted-foreground">
                              {t('docDesigner.layout.alwaysShown')}
                            </span>
                          ) : (
                            <label className="flex w-16 cursor-pointer items-center justify-end gap-1 text-[0.6875rem]">
                              <input
                                type="checkbox"
                                checked={!isHidden}
                                onChange={(e) =>
                                  setBlockVisible(id as HideableBlock, e.target.checked)
                                }
                                aria-label={t('docDesigner.layout.showBlock', { block: name })}
                                className="rounded border-gray-300"
                              />
                              <span>{t('docDesigner.layout.show')}</span>
                            </label>
                          )}
                        </li>
                      )
                    })}
                  </ol>
                </div>

                <div className="space-y-2 pt-1">
                  <p className="leading-none text-xs font-semibold">
                    {t('docDesigner.layout.placement')}
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-layout-headerTitleSide"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.layout.headerTitleSide')}
                      </Label>
                      <Select
                        value={config.layout.headerTitleSide}
                        onValueChange={(v) =>
                          setLayout({
                            headerTitleSide: v as DocumentLayoutConfig['headerTitleSide'],
                          })
                        }
                      >
                        <SelectTrigger
                          id="docd-layout-headerTitleSide"
                          className="h-8 text-xs"
                          aria-label={t('docDesigner.layout.headerTitleSide')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="right">
                            {t('docDesigner.layout.side.right')}
                          </SelectItem>
                          <SelectItem value="left">{t('docDesigner.layout.side.left')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-layout-partiesSide"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.layout.partiesSide')}
                      </Label>
                      <Select
                        value={config.layout.partiesSide}
                        onValueChange={(v) =>
                          setLayout({ partiesSide: v as DocumentLayoutConfig['partiesSide'] })
                        }
                      >
                        <SelectTrigger
                          id="docd-layout-partiesSide"
                          className="h-8 text-xs"
                          aria-label={t('docDesigner.layout.partiesSide')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="left">{t('docDesigner.layout.side.left')}</SelectItem>
                          <SelectItem value="right">
                            {t('docDesigner.layout.side.right')}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-layout-totalsPlacement"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.layout.totalsPlacement')}
                      </Label>
                      <Select
                        value={config.layout.totalsPlacement}
                        onValueChange={(v) =>
                          setLayout({
                            totalsPlacement: v as DocumentLayoutConfig['totalsPlacement'],
                          })
                        }
                      >
                        <SelectTrigger
                          id="docd-layout-totalsPlacement"
                          className="h-8 text-xs"
                          aria-label={t('docDesigner.layout.totalsPlacement')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="right">
                            {t('docDesigner.layout.side.right')}
                          </SelectItem>
                          <SelectItem value="left">{t('docDesigner.layout.side.left')}</SelectItem>
                          <SelectItem value="below">
                            {t('docDesigner.layout.totals.below')}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <p className="leading-none text-xs font-semibold">
                    {t('docDesigner.layout.page')}
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-layout-paperSize"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.layout.paperSize')}
                      </Label>
                      <Select
                        value={config.layout.paperSize}
                        onValueChange={(v) =>
                          setLayout({ paperSize: v as DocumentLayoutConfig['paperSize'] })
                        }
                      >
                        <SelectTrigger
                          id="docd-layout-paperSize"
                          className="h-8 text-xs"
                          aria-label={t('docDesigner.layout.paperSize')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="A4">{t('docDesigner.layout.paper.A4')}</SelectItem>
                          <SelectItem value="Letter">
                            {t('docDesigner.layout.paper.Letter')}
                          </SelectItem>
                          <SelectItem value="Legal">
                            {t('docDesigner.layout.paper.Legal')}
                          </SelectItem>
                          <SelectItem value="A5">{t('docDesigner.layout.paper.A5')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-layout-orientation"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.layout.orientation')}
                      </Label>
                      <Select
                        value={config.layout.orientation}
                        onValueChange={(v) =>
                          setLayout({ orientation: v as DocumentLayoutConfig['orientation'] })
                        }
                      >
                        <SelectTrigger
                          id="docd-layout-orientation"
                          className="h-8 text-xs"
                          aria-label={t('docDesigner.layout.orientation')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="portrait">
                            {t('docDesigner.layout.orientation.portrait')}
                          </SelectItem>
                          <SelectItem value="landscape">
                            {t('docDesigner.layout.orientation.landscape')}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-layout-margins"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.layout.margins')}
                      </Label>
                      <Select
                        value={config.layout.margins}
                        onValueChange={(v) =>
                          setLayout({ margins: v as DocumentLayoutConfig['margins'] })
                        }
                      >
                        <SelectTrigger
                          id="docd-layout-margins"
                          className="h-8 text-xs"
                          aria-label={t('docDesigner.layout.margins')}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="narrow">
                            {t('docDesigner.layout.margins.narrow')}
                          </SelectItem>
                          <SelectItem value="normal">
                            {t('docDesigner.layout.margins.normal')}
                          </SelectItem>
                          <SelectItem value="wide">
                            {t('docDesigner.layout.margins.wide')}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 3. LABELS & COLUMNS */}
            {activeSection === 'labels' && (
              <div className="space-y-4">
                <div className="space-y-1.5 rounded-lg border p-3 bg-muted/20">
                  <Label
                    htmlFor="docd-docLanguage"
                    className="text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Languages className="h-4 w-4 text-primary" />
                    <span>{t('docDesigner.docLanguage')}</span>
                  </Label>
                  <Select
                    value={config.localization.language}
                    onValueChange={(v) => setDocumentLanguage(v as DocumentLanguageSetting)}
                  >
                    <SelectTrigger
                      id="docd-docLanguage"
                      className="h-8 text-xs"
                      aria-label={t('docDesigner.docLanguage')}
                      data-testid="doc-designer-language"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="app">{t('docDesigner.docLanguage.app')}</SelectItem>
                      {UI_LOCALES.map((code) => (
                        <SelectItem key={code} value={code}>
                          {LOCALE_NAMES[code]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[0.6875rem] text-muted-foreground">
                    {t('docDesigner.docLanguageHint')}
                  </p>
                </div>
                <div className="space-y-3">
                  <p className="leading-none text-xs font-semibold">{t('docDesigner.docTitles')}</p>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-title-salesInvoice"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.title.salesInvoice')}
                      </Label>
                      <Input
                        id="docd-title-salesInvoice"
                        value={config.labels.salesInvoiceTitle}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            labels: { ...prev.labels, salesInvoiceTitle: e.target.value },
                          }))
                        }
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-title-vendorBill"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.title.vendorBill')}
                      </Label>
                      <Input
                        id="docd-title-vendorBill"
                        value={config.labels.vendorBillTitle}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            labels: { ...prev.labels, vendorBillTitle: e.target.value },
                          }))
                        }
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-kind-salesQuote"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.kind.salesQuote')}
                      </Label>
                      <Input
                        id="docd-kind-salesQuote"
                        value={config.labels.salesQuoteTitle}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            labels: { ...prev.labels, salesQuoteTitle: e.target.value },
                          }))
                        }
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label
                        htmlFor="docd-kind-purchaseOrder"
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {t('docDesigner.kind.purchaseOrder')}
                      </Label>
                      <Input
                        id="docd-kind-purchaseOrder"
                        value={config.labels.purchaseOrderTitle}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            labels: { ...prev.labels, purchaseOrderTitle: e.target.value },
                          }))
                        }
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-2 pt-2">
                  <p className="leading-none text-xs font-semibold">{t('docDesigner.columns')}</p>
                  <div className="space-y-2 rounded-md border p-3 bg-muted/20">
                    <label className="flex items-center gap-2 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={config.columns.showItemCode}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            columns: { ...prev.columns, showItemCode: e.target.checked },
                          }))
                        }
                        className="rounded border-gray-300"
                      />
                      <span>{t('docDesigner.col.itemCode')}</span>
                    </label>

                    <label className="flex items-center gap-2 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={config.columns.showItemNotes}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            columns: { ...prev.columns, showItemNotes: e.target.checked },
                          }))
                        }
                        className="rounded border-gray-300"
                      />
                      <span>{t('docDesigner.col.itemNotes')}</span>
                    </label>

                    <label className="flex items-center gap-2 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={config.columns.showUnitPrice}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            columns: { ...prev.columns, showUnitPrice: e.target.checked },
                          }))
                        }
                        className="rounded border-gray-300"
                      />
                      <span>{t('docDesigner.col.unitPrice')}</span>
                    </label>

                    <label className="flex items-center gap-2 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={config.columns.showTaxColumn}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            columns: { ...prev.columns, showTaxColumn: e.target.checked },
                          }))
                        }
                        className="rounded border-gray-300"
                      />
                      <span>{t('docDesigner.col.tax')}</span>
                    </label>
                  </div>
                </div>
              </div>
            )}

            {/* 4. PAYMENT & BANK ACCOUNTS */}
            {activeSection === 'payment' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-2 border-b">
                  <div>
                    <Label htmlFor="docd-showPayment" className="text-xs font-semibold">
                      {t('docDesigner.showPayment')}
                    </Label>
                    <p className="text-[0.6875rem] text-muted-foreground">
                      {t('docDesigner.showPaymentDesc')}
                    </p>
                  </div>
                  <input
                    id="docd-showPayment"
                    type="checkbox"
                    checked={config.payment.enabled}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        payment: { ...prev.payment, enabled: e.target.checked },
                      }))
                    }
                    className="h-4 w-4 rounded"
                  />
                </div>

                {config.payment.enabled && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <Label htmlFor="docd-bankName" className="text-xs">
                          {t('docDesigner.bankName')}
                        </Label>
                        <Input
                          id="docd-bankName"
                          value={config.payment.bankName}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              payment: { ...prev.payment, bankName: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.bankNamePh')}
                          className="h-8 text-xs"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="docd-accountNumber" className="text-xs">
                          {t('docDesigner.accountNumber')}
                        </Label>
                        <Input
                          id="docd-accountNumber"
                          value={config.payment.accountNumber}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              payment: { ...prev.payment, accountNumber: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.accountNumberPh')}
                          className="h-8 text-xs font-mono"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <Label htmlFor="docd-accountHolder" className="text-xs">
                          {t('docDesigner.accountHolder')}
                        </Label>
                        <Input
                          id="docd-accountHolder"
                          value={config.payment.accountHolder}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              payment: { ...prev.payment, accountHolder: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.companyNamePh')}
                          className="h-8 text-xs"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="docd-branch" className="text-xs">
                          {t('docDesigner.branch')}
                        </Label>
                        <Input
                          id="docd-branch"
                          value={config.payment.branch}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              payment: { ...prev.payment, branch: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.branchPh')}
                          className="h-8 text-xs"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor="docd-paymentNotes" className="text-xs">
                        {t('docDesigner.paymentNotes')}
                      </Label>
                      <textarea
                        id="docd-paymentNotes"
                        value={config.payment.paymentInstructions}
                        onChange={(e) =>
                          updateConfig((prev) => ({
                            ...prev,
                            payment: { ...prev.payment, paymentInstructions: e.target.value },
                          }))
                        }
                        rows={2}
                        placeholder={t('docDesigner.paymentNotesPh')}
                        className="w-full rounded-md border border-input bg-card px-3 py-1.5 text-xs shadow-xs focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 5. SIGNATURES & STAMP */}
            {activeSection === 'signatures' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-2 border-b">
                  <div>
                    <Label htmlFor="docd-showSignatures" className="text-xs font-semibold">
                      {t('docDesigner.showSignatures')}
                    </Label>
                    <p className="text-[0.6875rem] text-muted-foreground">
                      {t('docDesigner.showSignaturesDesc')}
                    </p>
                  </div>
                  <input
                    id="docd-showSignatures"
                    type="checkbox"
                    checked={config.signatures.enabled}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        signatures: { ...prev.signatures, enabled: e.target.checked },
                      }))
                    }
                    className="h-4 w-4 rounded"
                  />
                </div>

                {config.signatures.enabled && (
                  <div className="space-y-4">
                    {/* Stamp Upload */}
                    <div className="rounded-md border p-3 bg-muted/20 space-y-2">
                      <p className="leading-none text-xs font-semibold">{t('docDesigner.stamp')}</p>
                      <div className="flex items-center gap-3">
                        {config.signatures.stampUrl ? (
                          <div className="relative group rounded border p-1 bg-white flex items-center justify-center h-16 w-24">
                            <img
                              src={config.signatures.stampUrl}
                              alt={t('docDesigner.stampAlt')}
                              className="max-h-14 max-w-20 object-contain"
                            />
                            <button
                              aria-label={t('docDesigner.removeStamp')}
                              type="button"
                              onClick={() =>
                                updateConfig((prev) => ({
                                  ...prev,
                                  signatures: { ...prev.signatures, stampUrl: null },
                                }))
                              }
                              className="absolute -top-1.5 -right-1.5 bg-destructive text-destructive-foreground rounded-full p-0.5 shadow"
                              title={t('docDesigner.removeStamp')}
                            >
                              <Trash2 className="h-2.5 w-2.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="h-16 w-24 border border-dashed rounded flex items-center justify-center text-[0.6875rem] text-muted-foreground bg-muted/30">
                            {t('docDesigner.noStamp')}
                          </div>
                        )}
                        <div className="flex-1 space-y-1">
                          <input
                            aria-label={t('docDesigner.uploadStamp')}
                            ref={stampInputRef}
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            className="hidden"
                            onChange={handleStampFileChange}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => stampInputRef.current?.click()}
                            className="h-7 text-xs gap-1"
                          >
                            <Upload className="h-3 w-3" />
                            <span>{t('docDesigner.uploadStamp')}</span>
                          </Button>
                          <p className="text-[0.6875rem] text-muted-foreground">
                            {t('docDesigner.stampHint')}
                          </p>
                        </div>
                      </div>
                    </div>

                    {/* Left & Right Signers */}
                    <div className="grid grid-cols-2 gap-3">
                      {/* Left: Customer/Recipient */}
                      <div className="space-y-2 border rounded-md p-3 bg-muted/10">
                        <Label htmlFor="docd-leftBox" className="text-xs font-medium">
                          {t('docDesigner.leftBox')}
                        </Label>
                        <Input
                          id="docd-leftBox"
                          value={config.signatures.leftTitle}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              signatures: { ...prev.signatures, leftTitle: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.leftTitlePh')}
                          className="h-7 text-xs"
                        />
                        <Input
                          aria-label={`${t('docDesigner.leftBox')}: ${t('docDesigner.signerNamePh')}`}
                          value={config.signatures.leftSignerName}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              signatures: { ...prev.signatures, leftSignerName: e.target.value },
                            }))
                          }
                          placeholder="( .......................... )"
                          className="h-7 text-xs font-mono"
                        />
                        <Input
                          aria-label={`${t('docDesigner.leftBox')}: ${t('docDesigner.signerRolePh')}`}
                          value={config.signatures.leftSignerRole}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              signatures: { ...prev.signatures, leftSignerRole: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.section.signatures')}
                          className="h-7 text-xs"
                        />
                      </div>

                      {/* Right: Company */}
                      <div className="space-y-2 border rounded-md p-3 bg-muted/10">
                        <Label htmlFor="docd-rightBox" className="text-xs font-medium">
                          {t('docDesigner.rightBox')}
                        </Label>
                        <Input
                          id="docd-rightBox"
                          value={config.signatures.rightTitle}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              signatures: { ...prev.signatures, rightTitle: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.rightTitlePh')}
                          className="h-7 text-xs"
                        />
                        <Input
                          aria-label={`${t('docDesigner.rightBox')}: ${t('docDesigner.signerNamePh')}`}
                          value={config.signatures.rightSignerName}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              signatures: { ...prev.signatures, rightSignerName: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.signerNamePh')}
                          className="h-7 text-xs"
                        />
                        <Input
                          aria-label={`${t('docDesigner.rightBox')}: ${t('docDesigner.signerRolePh')}`}
                          value={config.signatures.rightSignerRole}
                          onChange={(e) =>
                            updateConfig((prev) => ({
                              ...prev,
                              signatures: { ...prev.signatures, rightSignerRole: e.target.value },
                            }))
                          }
                          placeholder={t('docDesigner.signerRolePh')}
                          className="h-7 text-xs"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 6. TERMS & FOOTER */}
            {activeSection === 'terms' && (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="docd-termsLabel" className="text-xs font-semibold">
                    {t('docDesigner.termsLabel')}
                  </Label>
                  <textarea
                    id="docd-termsLabel"
                    value={config.terms.termsAndConditions}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        terms: { ...prev.terms, termsAndConditions: e.target.value },
                      }))
                    }
                    rows={6}
                    placeholder={t('docDesigner.termsPh')}
                    className="w-full rounded-md border border-input bg-card px-3 py-2 text-xs shadow-xs focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring font-mono leading-relaxed"
                  />
                  <p className="text-[0.6875rem] text-muted-foreground">
                    {t('docDesigner.termsHint')}
                  </p>
                </div>

                <div className="space-y-1.5 pt-2">
                  <Label htmlFor="docd-footerNote" className="text-xs font-semibold">
                    {t('docDesigner.footerNote')}
                  </Label>
                  <Input
                    id="docd-footerNote"
                    value={config.terms.footerNote}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        terms: { ...prev.terms, footerNote: e.target.value },
                      }))
                    }
                    placeholder={t('docDesigner.footerNotePh')}
                    className="h-8 text-xs"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN: Interactive Live A4 Preview Canvas */}
        <div className="lg:col-span-7 flex flex-col min-h-0 bg-slate-950 border border-slate-800 rounded-lg shadow-inner overflow-hidden">
          {/* Canvas Top Bar */}
          <div className="flex items-center justify-between px-4 py-2 bg-slate-900 border-b border-slate-800 text-slate-200">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-medium text-slate-300">
                {t('docDesigner.livePreview', { number: sampleDoc.documentNumber })}
              </span>
            </div>

            {/* Zoom Controls */}
            <div className="flex items-center gap-1 bg-slate-800/80 rounded-md p-0.5 border border-slate-700">
              <Button
                aria-label={t('docDesigner.zoomOut')}
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-slate-400 hover:text-white"
                onClick={() => setZoom(Math.max(0.3, zoomScale - 0.08))}
                title={t('docDesigner.zoomOut')}
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </Button>
              <span className="text-[0.6875rem] font-mono px-1.5 min-w-10 text-center text-slate-300">
                {Math.round(zoomScale * 100)}%
              </span>
              <Button
                aria-label={t('docDesigner.zoomIn')}
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-slate-400 hover:text-white"
                onClick={() => setZoom(Math.min(1.5, zoomScale + 0.08))}
                title={t('docDesigner.zoomIn')}
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </Button>
              <Button
                aria-label={t('docDesigner.fit')}
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-slate-400 hover:text-white"
                onClick={() => setZoom(null)}
                title={t('docDesigner.fit')}
              >
                <Maximize2 className="h-3 w-3" />
              </Button>
            </div>
          </div>

          {/* Canvas Viewport */}
          <div
            ref={canvasRef}
            className="min-h-0 flex-1 overflow-auto p-4 [scrollbar-gutter:stable]"
          >
            {/* As large as the sheet looks, so zooming in can scroll to every edge. */}
            <div
              style={{ width: sheet.width * zoomScale, height: sheet.height * zoomScale }}
              className="mx-auto overflow-hidden rounded-md bg-white shadow-2xl"
            >
              {/* Keyed by its HTML: a sandboxed srcdoc frame whose document is
                  replaced while its first load is in flight can stay blank for
                  good (cold start, when the saved design arrives after mount).
                  A fresh element per document always lays out. */}
              <iframe
                key={previewHtml}
                title={t('docDesigner.previewFrame')}
                className="origin-top-left border-none bg-white pointer-events-none"
                style={{
                  width: sheet.width,
                  height: sheet.height,
                  transform: `scale(${zoomScale})`,
                }}
                sandbox=""
                srcDoc={previewHtml}
                data-testid="doc-designer-preview-iframe"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
