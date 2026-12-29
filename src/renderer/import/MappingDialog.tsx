/**
 * MappingDialog — the user-facing column-mapping UI for the
 * Wave-3 import pipeline (plan todo 17).
 *
 * Flow:
 *
 *   1. Parent (Customers / Suppliers page) opens the dialog after
 *      a successful `import:pickFile` IPC call. The dialog receives
 *      `{ path, format, headers }` (+ optional `fileToken`/`fileName`) as
 *      the `file` prop. `path` / `fileToken` is the OPAQUE token main
 *      returned — never a filesystem path; it is passed back verbatim as
 *      `fileToken` to `import:previewRows` / `import:run`.
 *   2. Dialog renders one row per detected header; each row has a
 *      `<select>` populated with every target field for the entity
 *      + a "Not imported" option.
 *   3. Auto-suggest: a header whose normalized text equals a target
 *      field key is pre-selected (case-insensitive exact match —
 *      the plan explicitly says "do NOT auto-map by header name
 *      ONLY" because of translation collisions, so this is just a
 *      initial guess the user can override).
 *   4. Buttons:
 *        - `Save mapping`  → `import:saveMapping` (named, persisted).
 *        - `Preview`       → `import:previewRows` (first 5 rows).
 *        - `Dry run`       → `import:run` with `dryRun: true`.
 *        - `Import`        → `import:run` with `dryRun: false`.
 *
 * Why the renderer doesn't read the file itself: the renderer is
 * sandboxed (no `fs`, no `dialog`). All file I/O goes through main-
 * process IPC. The dialog only orchestrates the channel calls +
 * renders the result.
 */

import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import type { ImportEntity, ImportFileFormat, ImportMappingJson } from '@shared/ipc'
import { FileSpreadsheet } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { TemplateDownloadButton } from './TemplateDownloadButton'
import { IMPORT_ENTITY_KEY } from './templateUtils'

/**
 * Per-entity target schema. The renderer pulls these from a hard-
 * coded list here so the dialog doesn't have to know the entity's
 * master-data shape — the IPC's `import:run` re-validates on main
 * anyway. Order matters: required fields first so the dropdown's
 * default selection lands on the most important slot.
 */
const PARTY_FIELDS: Array<{ key: string; labelKey: string; required: boolean }> = [
  { key: 'code', labelKey: 'masters.code', required: true },
  { key: 'name', labelKey: 'masters.name', required: true },
  { key: 'email', labelKey: 'masters.email', required: false },
  { key: 'phone', labelKey: 'masters.phone', required: false },
  { key: 'address', labelKey: 'masters.address', required: false },
  { key: 'defaultCurrency', labelKey: 'masters.defaultCurrency', required: false },
  { key: 'taxId', labelKey: 'masters.taxId', required: false },
]

const TARGET_FIELDS: Record<
  ImportEntity,
  Array<{ key: string; labelKey: string; required: boolean }>
> = {
  customer: PARTY_FIELDS,
  supplier: PARTY_FIELDS,
  item: [
    { key: 'sku', labelKey: 'inventory.sku', required: true },
    { key: 'name', labelKey: 'inventory.name', required: true },
    { key: 'uom', labelKey: 'inventory.list.unit', required: false },
    { key: 'defaultCost', labelKey: 'inventory.defaultCost', required: false },
  ],
}

const NOT_IMPORTED = 'not_imported'

/** Failed rows listed in the dialog; the rest are in the failed-rows file. */
const MAX_FAILED_ROWS_SHOWN = 20

/** Normalize a header for case-insensitive exact match against target keys. */
function normalizeHeader(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
}

/** Pick the default target for a header (or NOT_IMPORTED). */
function autoSuggest(header: string, fields: ReadonlyArray<{ key: string }>): string {
  const norm = normalizeHeader(header)
  for (const f of fields) {
    if (normalizeHeader(f.key) === norm) return f.key
  }
  return NOT_IMPORTED
}

export interface MappingDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly entity: ImportEntity
  /**
   * Picked-file metadata. The parent invokes `importPickFile` first
   * and passes the success payload here. When `null`, the dialog
   * shows the empty state.
   */
  readonly file: {
    /** Opaque token from `import:pickFile` (deprecated alias of `fileToken`). */
    path: string
    /** Opaque token from `import:pickFile`. Preferred over `path`. */
    fileToken?: string
    /** Display name of the picked file. */
    fileName?: string
    format: ImportFileFormat
    headers: string[]
  } | null
  /** Fired after a successful non-dry-run import. */
  readonly onImportComplete?: (mapping: ImportMappingJson) => void
}

export function MappingDialog({
  open,
  onOpenChange,
  entity,
  file,
  onImportComplete,
}: MappingDialogProps) {
  const t = useT()
  const targetFields = TARGET_FIELDS[entity]

  // Per-header → target field map. Rebuilt when the picked file changes
  // so switching files resets the auto-suggest.
  const [mapping, setMapping] = useState<Record<string, string>>({})
  const [mappingName, setMappingName] = useState<string>('')
  const [preview, setPreview] = useState<{
    headers: string[]
    rows: Array<Record<string, unknown>>
  } | null>(null)
  const [busy, setBusy] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [failedRows, setFailedRows] = useState<ReadonlyArray<{ rowIndex: number; reason: string }>>(
    []
  )

  // Rebuild mapping state when the file changes (auto-suggest pass).
  useEffect(() => {
    if (!file) {
      setMapping({})
      setPreview(null)
      setError(null)
      setResult(null)
      return
    }
    const next: Record<string, string> = {}
    for (const h of file.headers) {
      next[h] = autoSuggest(h, targetFields)
    }
    setMapping(next)
    setPreview(null)
    setError(null)
    setResult(null)
  }, [file, targetFields])

  const cleanedMapping = useMemo<ImportMappingJson>(() => {
    const out: Record<string, string> = {}
    for (const [src, tgt] of Object.entries(mapping)) {
      if (tgt && tgt !== NOT_IMPORTED) out[src] = tgt
    }
    return out
  }, [mapping])

  const hasAnyMapping = Object.keys(cleanedMapping).length > 0

  function updateHeader(header: string, value: string): void {
    setMapping((prev) => ({ ...prev, [header]: value }))
  }

  async function handleSave(): Promise<void> {
    if (!file || !mappingName.trim() || !hasAnyMapping) {
      setError(t('import.invalidSave'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await window.api.importSaveMapping({
        name: mappingName.trim(),
        entity,
        fileFormat: file.format,
        mapping: cleanedMapping,
      })
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      setResult(t('import.mappingSaved'))
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  async function handlePreview(): Promise<void> {
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      const res = await window.api.importPreviewRows({
        fileToken: file.fileToken ?? file.path,
        entity,
        fileFormat: file.format,
        mapping: cleanedMapping,
        limit: 5,
      })
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      setPreview({ headers: res.headers, rows: res.rows })
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRun(dryRun: boolean): Promise<void> {
    if (!file) return
    if (!hasAnyMapping) {
      setError(t('import.invalidSave'))
      return
    }
    setBusy(true)
    setError(null)
    setFailedRows([])
    try {
      const res = await window.api.importRun({
        fileToken: file.fileToken ?? file.path,
        entity,
        fileFormat: file.format,
        mapping: cleanedMapping,
        dryRun,
      })
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      setResult(
        dryRun
          ? t('import.dryRunResult', {
              ok: res.rowsOk,
              failed: res.rowsFailed,
              total: res.rowsTotal,
            })
          : t('import.runResult', {
              ok: res.rowsOk,
              failed: res.rowsFailed,
              total: res.rowsTotal,
            })
      )
      setFailedRows(res.failedRows)
      if (!dryRun) {
        onImportComplete?.(cleanedMapping)
        // Close when everything imported so the parent can refresh its
        // table; with failed rows stay open so they can be read.
        if (res.rowsFailed === 0) onOpenChange(false)
      }
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Fits the window: header and buttons stay put, the body scrolls. */}
      <DialogContent formKey={result ?? ''} className="flex max-h-[90vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle>{t('import.title')}</DialogTitle>
          <DialogDescription>
            {file
              ? t('import.fileLabel', {
                  path: file.fileName ?? '',
                  count: file.headers.length,
                })
              : t('import.noFile')}
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-6 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6">
          {/* Template Helper Card */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3 rounded-lg border border-emerald-500/30 bg-emerald-500/5">
            <div className="flex items-center gap-2.5">
              <FileSpreadsheet className="h-5 w-5 text-emerald-700 dark:text-emerald-400 shrink-0" />
              <div>
                <div className="text-xs font-semibold text-foreground">
                  {t('import.template.download')}
                </div>
                <div className="text-[0.6875rem] text-muted-foreground">
                  {t('import.template.helperDesc', { entity: t(IMPORT_ENTITY_KEY[entity]) })}
                </div>
              </div>
            </div>
            <TemplateDownloadButton entity={entity} size="sm" />
          </div>

          {!file ? (
            <p className="text-sm text-muted-foreground">{t('import.noFileHint')}</p>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="mapping-name">{t('import.mappingName')}</Label>
                <Input
                  id="mapping-name"
                  data-testid="mapping-name-input"
                  value={mappingName}
                  onChange={(e) => setMappingName(e.target.value)}
                  placeholder={t('import.mappingNamePlaceholder')}
                />
              </div>

              <div className="flex flex-col gap-2 max-h-72 overflow-y-auto rounded-md border p-2">
                {file.headers.map((header) => (
                  <div
                    key={header}
                    data-testid={`mapping-row-${header}`}
                    className="flex items-center gap-3"
                  >
                    <span className="w-40 truncate font-mono text-sm">{header}</span>
                    <Select
                      value={mapping[header] ?? NOT_IMPORTED}
                      onValueChange={(v) => updateHeader(header, v)}
                    >
                      <SelectTrigger aria-label={header} className="flex-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NOT_IMPORTED}>{t('import.notImported')}</SelectItem>
                        {targetFields.map((f) => (
                          <SelectItem key={f.key} value={f.key}>
                            {t(f.labelKey)}
                            {f.required ? ' *' : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>

              {preview && preview.rows.length > 0 && (
                <div className="flex flex-col gap-2">
                  <p className="text-sm font-medium leading-none">{t('import.preview')}</p>
                  <div className="rounded-md border p-2 text-sm">
                    {preview.rows.map((row, idx) => {
                      // Stable key derived from content so React
                      // doesn't warn about index-as-key (the row
                      // content changes when the user picks a
                      // different header → field mapping).
                      const key = `preview-row-${idx}-${Object.values(row).join('|')}`
                      return (
                        <div
                          key={key}
                          data-testid={`mapping-preview-row-${idx}`}
                          className="font-mono"
                        >
                          {Object.entries(row)
                            .map(([k, v]) => `${k}=${String(v ?? '')}`)
                            .join(' · ')}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  data-testid="mapping-error"
                  className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  {error}
                </div>
              )}

              {result && (
                <div
                  role="status"
                  data-testid="mapping-result"
                  className="rounded-md border bg-muted px-3 py-2 text-sm"
                >
                  {result}
                  {failedRows.length > 0 && (
                    <ul data-testid="mapping-failed-rows" className="mt-2 flex flex-col gap-0.5">
                      {failedRows.slice(0, MAX_FAILED_ROWS_SHOWN).map((row) => (
                        <li key={row.rowIndex} className="break-words text-destructive">
                          {t('import.failedRowLine', { row: row.rowIndex, reason: row.reason })}
                        </li>
                      ))}
                      {failedRows.length > MAX_FAILED_ROWS_SHOWN && (
                        <li className="text-muted-foreground">
                          {t('import.failedRowsMore', {
                            count: failedRows.length - MAX_FAILED_ROWS_SHOWN,
                          })}
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={handlePreview}
            disabled={!file || busy}
            data-testid="mapping-preview-button"
          >
            {t('import.preview')}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={handleSave}
            disabled={!file || !mappingName.trim() || !hasAnyMapping || busy}
            data-testid="mapping-save-button"
          >
            {t('import.saveMapping')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => handleRun(true)}
            disabled={!file || busy || !hasAnyMapping}
            data-testid="mapping-dry-run-button"
          >
            {t('import.dryRun')}
          </Button>
          <Button
            type="button"
            onClick={() => handleRun(false)}
            disabled={!file || busy || !hasAnyMapping}
            data-testid="mapping-run-button"
          >
            {t('import.run')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
