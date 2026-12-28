/**
 * Import IPC handlers (plan todo 17).
 *
 * Electron-free handlers — tests call these directly against a real
 * `:memory:` DB. The renderer never gets direct `fs` / `dialog`
 * access, so file picking + header detection + preview must happen
 * here.
 *
 * The handlers wrap three concerns:
 *
 *   1. **File pick** (`handleImportPickFile`) — opens the native
 *      `dialog.showOpenDialog`, detects format from the extension,
 *      and reads the headers from the first row. The renderer never
 *      touches `node:fs`.
 *   2. **Mapping persistence** (`saveMapping` / `listMappings` /
 *      `deleteMapping`) — thin wrappers around
 *      `src/main/import/mappings.ts`. We translate the service-level
 *      `Error.message` into the stable IPC error code
 *      `IMPORT_INVALID_INPUT`.
 *   3. **Pipeline execution** (`handleImportRun` /
 *      `handleImportPreviewRows`) — assembles entity-specific
 *      Zod schema + DB insert callback from the `entity` literal,
 *      then delegates to the generic `runImport` /
 *      `parseFile` from `src/main/import/pipeline.ts`.
 *
 * Why entity-specific insertion lives here (not in the pipeline):
 * the pipeline is entity-agnostic by design — it's a closed box that
 * takes a schema + an `insertValidRow` callback. This handler is
 * where we wire each entity to its master table insert. New entities
 * (todo 18 inventory, todo 19 sales, todo 20 purchasing) plug in by
 * extending `entityInserters`.
 */
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type {
  ImportDeleteMappingRequest,
  ImportDeleteMappingResponse,
  ImportEntity,
  ImportFailedRow,
  ImportFileFormat,
  ImportListMappingsRequest,
  ImportListMappingsResponse,
  ImportMapping,
  ImportPickFileRequest,
  ImportPickFileResponse,
  ImportPreviewRowsRequest,
  ImportPreviewRowsResponse,
  ImportRunRequest,
  ImportRunResponse,
  ImportSaveMappingRequest,
  ImportSaveMappingResponse,
} from '../../shared/ipc'
import { getCurrentActorUserId } from '../auth/actor-context'
import {
  type ColumnMapping,
  deleteMapping,
  listMappings as listMappingsService,
  type ImportMapping as ServiceMapping,
  saveMapping as saveMappingService,
} from '../import/mappings'
import { applyMapping, detectFormat, parseFile, readHeaders, runImport } from '../import/pipeline'
import { createItem } from '../inventory/service'
import { createCustomer, createSupplier } from '../masters/service'

/** Stable error envelope shared by the import handlers. */
export type ImportError = {
  ok: false
  code:
    | 'IMPORT_TRANSACTION_FAILED'
    | 'IMPORT_FILE_READ_ERROR'
    | 'IMPORT_INVALID_INPUT'
    | 'IMPORT_UNSUPPORTED_FORMAT'
    | 'IMPORT_PICKER_CANCELLED'
  message: string
}

/**
 * Resolve the entity's "create" callback. The pipeline's
 * `insertValidRow(row)` is the only caller; we pin `created_by_user_id`
 * to `null` for V1 (AuthContext arrives in todo 25).
 *
 * A callback that throws (a duplicate `code` / `sku`, a service rule)
 * fails only its own row: the pipeline runs each insert in a savepoint
 * and lists the row in `failedRows`; the other rows still import.
 */
type CustomerImportRow = z.infer<typeof customerImportSchema>
type SupplierImportRow = z.infer<typeof supplierImportSchema>
type ItemImportRow = z.infer<typeof itemImportSchema>

/**
 * Strip null/undefined optional fields so the master service's strict
 * optional types accept the row (the Zod schema uses `.nullish()`,
 * which permits `null`; the service signature is `?: string` so it
 * rejects `null`).
 */
function stripNulls<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (v !== null && v !== undefined) out[k] = v
  }
  return out
}

const entityInserters: Record<ImportEntity, (row: Record<string, unknown>) => void> = {
  customer: (row) => {
    const r = stripNulls(row as CustomerImportRow)
    createCustomer({
      code: String(r.code),
      name: r.name as string,
      createdByUserId: getCurrentActorUserId(),
      ...(r.email !== undefined ? { email: r.email as string } : {}),
      ...(r.phone !== undefined ? { phone: String(r.phone) } : {}),
      ...(r.address !== undefined ? { address: r.address as string } : {}),
      ...(r.defaultCurrency !== undefined ? { defaultCurrency: r.defaultCurrency as string } : {}),
      ...(r.taxId !== undefined ? { taxId: String(r.taxId) } : {}),
    })
  },
  supplier: (row) => {
    const r = stripNulls(row as SupplierImportRow)
    createSupplier({
      code: String(r.code),
      name: r.name as string,
      createdByUserId: getCurrentActorUserId(),
      ...(r.email !== undefined ? { email: r.email as string } : {}),
      ...(r.phone !== undefined ? { phone: String(r.phone) } : {}),
      ...(r.address !== undefined ? { address: r.address as string } : {}),
      ...(r.defaultCurrency !== undefined ? { defaultCurrency: r.defaultCurrency as string } : {}),
      ...(r.taxId !== undefined ? { taxId: String(r.taxId) } : {}),
    })
  },
  item: (row) => {
    const r = stripNulls(row as ItemImportRow)
    createItem({
      sku: String(r.sku),
      name: r.name as string,
      createdByUserId: getCurrentActorUserId(),
      ...(r.uom !== undefined ? { uom: r.uom as string } : {}),
      ...(r.defaultCost !== undefined ? { defaultCost: String(r.defaultCost) } : {}),
    })
  },
}

// ── Picked-file tokens ──────────────────────────────────────────────────
//
// The renderer never handles filesystem paths for imports. `import:pickFile`
// maps the dialog-chosen path to an opaque, unguessable token; `import:run`
// and `import:previewRows` accept ONLY that token, so a compromised renderer
// cannot make main read arbitrary files.

const PICKED_FILE_TTL_MS = 60 * 60 * 1000
const MAX_PICKED_FILES = 50
const pickedFiles = new Map<string, { path: string; createdAt: number }>()

/** Register a dialog-approved path and return its opaque token. */
export function registerPickedFile(path: string, now: number = Date.now()): string {
  for (const [token, entry] of pickedFiles) {
    if (now - entry.createdAt > PICKED_FILE_TTL_MS) pickedFiles.delete(token)
  }
  while (pickedFiles.size >= MAX_PICKED_FILES) {
    const oldest = pickedFiles.keys().next().value
    if (oldest === undefined) break
    pickedFiles.delete(oldest)
  }
  const token = `imp_${randomBytes(16).toString('hex')}`
  pickedFiles.set(token, { path, createdAt: now })
  return token
}

/** Resolve a token from `import:pickFile` back to its path (null if unknown/expired). */
export function resolvePickedFile(token: string, now: number = Date.now()): string | null {
  const entry = pickedFiles.get(token)
  if (!entry) return null
  if (now - entry.createdAt > PICKED_FILE_TTL_MS) {
    pickedFiles.delete(token)
    return null
  }
  return entry.path
}

/** Test-only. */
export function _resetPickedFilesForTests(): void {
  pickedFiles.clear()
}

const UNKNOWN_TOKEN_MESSAGE = 'Unknown or expired import file; pick the file again'

/**
 * Native file-picker wrapper.
 *
 * Takes a `dialogFactory` so tests can substitute a deterministic
 * stub without booting Electron. The production handler in
 * `src/main/ipc/index.ts` passes `dialog.showOpenDialog` from the
 * `electron` module.
 */
export async function handleImportPickFile(
  request: ImportPickFileRequest,
  deps: {
    showOpenDialog: (options: {
      title: string
      filters: Array<{ name: string; extensions: string[] }>
    }) => Promise<{ canceled: boolean; filePaths: string[] }>
    userDataPath: string
  }
): Promise<ImportPickFileResponse> {
  const result = await deps.showOpenDialog({
    title: `Import ${request.entity} data`,
    filters: [
      { name: 'Spreadsheet', extensions: ['xlsx', 'xls'] },
      { name: 'CSV', extensions: ['csv'] },
      { name: 'JSON', extensions: ['json'] },
    ],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return {
      ok: false,
      code: 'IMPORT_PICKER_CANCELLED',
      message: 'File picker cancelled',
    }
  }
  const path = result.filePaths[0] as string
  let format: ImportFileFormat
  try {
    format = detectFormat(path)
  } catch (err) {
    return {
      ok: false,
      code: 'IMPORT_UNSUPPORTED_FORMAT',
      message: err instanceof Error ? err.message : String(err),
    }
  }
  try {
    // Header row only — never parse the whole file just to show columns.
    const headers = await readHeaders(path, format)
    const fileToken = registerPickedFile(path)
    // `path` is kept as a deprecated alias of `fileToken` for callers that
    // still read `res.path`; it is NOT a filesystem path.
    return { ok: true, fileToken, fileName: basename(path), path: fileToken, format, headers }
  } catch (err) {
    return {
      ok: false,
      code: 'IMPORT_FILE_READ_ERROR',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

export function handleImportSaveMapping(
  request: ImportSaveMappingRequest
): ImportSaveMappingResponse {
  try {
    const mapping = saveMappingService({
      name: request.name,
      entity: request.entity,
      fileFormat: request.fileFormat,
      mapping: request.mapping as ColumnMapping,
      createdByUserId: getCurrentActorUserId(),
    })
    return { ok: true, mapping: toIpcMapping(mapping) }
  } catch (err) {
    return {
      ok: false,
      code: 'IMPORT_INVALID_INPUT',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

export function handleImportListMappings(
  request: ImportListMappingsRequest
): ImportListMappingsResponse {
  const mappings = listMappingsService(
    request.entity !== undefined ? { entity: request.entity } : {}
  )
  return { ok: true, mappings: mappings.map(toIpcMapping) }
}

/** Project the service-layer mapping into the strict IPC type. */
function toIpcMapping(m: ServiceMapping): ImportMapping {
  return {
    id: m.id,
    name: m.name,
    entity: m.entity as ImportEntity,
    fileFormat: m.fileFormat as ImportFileFormat,
    mapping: { ...m.mapping },
    createdByUserId: m.createdByUserId,
    createdAt: m.createdAt,
  }
}

export function handleImportDeleteMapping(
  request: ImportDeleteMappingRequest
): ImportDeleteMappingResponse {
  deleteMapping(request.id)
  return { ok: true }
}

/** Failed-rows CSV directory under the userData tree. */
function failedCsvDir(userDataPath: string): string {
  return join(userDataPath, 'imports')
}

/**
 * Run the import pipeline against a file.
 *
 * `dryRun: true` returns the validation result without DB writes —
 * the UI uses this as its "Preview" button behavior. `dryRun: false`
 * (or absent) executes inside a transaction per todo 16's atomicity
 * contract.
 */
/** Internal run request: the token already resolved to a dialog-approved path. */
export type ImportRunResolved = Omit<ImportRunRequest, 'fileToken'> & { path: string }
export type ImportPreviewResolved = Omit<ImportPreviewRowsRequest, 'fileToken'> & { path: string }

/** `import:run` IPC entry — accepts only a token from `import:pickFile`. */
export async function handleImportRunByToken(
  request: ImportRunRequest,
  deps: { userDataPath: string }
): Promise<ImportRunResponse> {
  const { fileToken, ...rest } = request
  const path = resolvePickedFile(fileToken)
  if (path === null) {
    return {
      ok: false,
      code: 'IMPORT_FILE_READ_ERROR',
      message: UNKNOWN_TOKEN_MESSAGE,
      runId: 'none',
    }
  }
  return handleImportRun({ ...rest, path }, deps)
}

/** `import:previewRows` IPC entry — accepts only a token from `import:pickFile`. */
export async function handleImportPreviewRowsByToken(
  request: ImportPreviewRowsRequest
): Promise<ImportPreviewRowsResponse> {
  const { fileToken, ...rest } = request
  const path = resolvePickedFile(fileToken)
  if (path === null) {
    return { ok: false, code: 'IMPORT_FILE_READ_ERROR', message: UNKNOWN_TOKEN_MESSAGE }
  }
  return handleImportPreviewRows({ ...rest, path })
}

export async function handleImportRun(
  request: ImportRunResolved,
  deps: { userDataPath: string }
): Promise<ImportRunResponse> {
  const insertValidRow = entityInserters[request.entity]
  try {
    const result = await runImport({
      filePath: request.path,
      mapping: request.mapping as ColumnMapping,
      schema: entitySchemas[request.entity],
      insertValidRow,
      failedCsvDir: failedCsvDir(deps.userDataPath),
      dryRun: request.dryRun ?? false,
    })

    if (!result.ok) {
      return {
        ok: false,
        code: 'IMPORT_TRANSACTION_FAILED',
        message: result.errors.join('; ') || 'transaction failed',
        runId: result.runId,
      }
    }

    const failedRows: ImportFailedRow[] = result.failedRows.map((f) => ({
      rowIndex: f.rowIndex,
      reason: f.reason,
      raw: f.raw,
    }))
    return {
      ok: true,
      runId: result.runId,
      rowsTotal: result.rowsTotal,
      rowsOk: result.rowsOk,
      rowsFailed: result.rowsFailed,
      failedRows,
      ...(result.failedCsvPath !== undefined ? { failedCsvPath: result.failedCsvPath } : {}),
      dryRun: result.dryRun,
    }
  } catch (err) {
    return {
      ok: false,
      code: 'IMPORT_FILE_READ_ERROR',
      message: err instanceof Error ? err.message : String(err),
      runId: 'unknown',
    }
  }
}

/**
 * Apply the mapping to the first N rows of the file and return them
 * for the UI's preview table. No DB write, no validation — the user
 * is just eyeballing "is the right column going into the right field".
 *
 * Reads the file server-side (renderer is sandboxed) but does NOT
 * re-run the pipeline — we want the raw mapped rows even when Zod
 * would reject them, so the user can see the gap and fix the mapping.
 */
export async function handleImportPreviewRows(
  request: ImportPreviewResolved
): Promise<ImportPreviewRowsResponse> {
  const limit = request.limit ?? 5
  try {
    const format = request.fileFormat
    const rows = await parseFile(request.path, format, { maxRows: limit })
    const sliced = rows.slice(0, limit)
    const headers = rows.length > 0 ? Object.keys(rows[0] ?? {}) : []
    const mapped = sliced.map((raw) => applyMapping(raw, request.mapping as ColumnMapping))
    return {
      ok: true,
      headers: request.mapping ? mappedHeaders(headers, request.mapping as ColumnMapping) : headers,
      rows: mapped,
    }
  } catch (err) {
    return {
      ok: false,
      code: 'IMPORT_FILE_READ_ERROR',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Headers after mapping — the target keys for every mapped source column. */
function mappedHeaders(headers: string[], mapping: ColumnMapping): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const h of headers) {
    const target = mapping[h] ?? h
    if (!seen.has(target)) {
      seen.add(target)
      out.push(target)
    }
  }
  return out
}

/**
 * Entity-specific Zod schemas for the pipeline's per-row validator.
 *
 * These mirror the master-data input shape — fields are camelCase
 * because the mapping already renamed `customer_id → code` etc.
 * Email is optional, but when present must look like an email; phone /
 * address / taxId are free text.
 */
const customerImportSchema = z.object({
  code: z.union([z.string(), z.number()]).transform(String),
  name: z.string().min(1),
  // `.nullish()` accepts null AND undefined — the pipeline's
  // `defval: null` for xlsx blanks produces null, not undefined.
  email: z.string().email().nullish(),
  phone: z.union([z.string(), z.number()]).transform(String).nullish(),
  address: z.string().nullish(),
  defaultCurrency: z.string().min(1).nullish(),
  taxId: z.union([z.string(), z.number()]).transform(String).nullish(),
})

const supplierImportSchema = z.object({
  code: z.union([z.string(), z.number()]).transform(String),
  name: z.string().min(1),
  email: z.string().email().nullish(),
  phone: z.union([z.string(), z.number()]).transform(String).nullish(),
  address: z.string().nullish(),
  defaultCurrency: z.string().min(1).nullish(),
  taxId: z.union([z.string(), z.number()]).transform(String).nullish(),
})

const itemImportSchema = z.object({
  sku: z.union([z.string(), z.number()]).transform(String),
  name: z.string().min(1),
  uom: z.string().nullish(),
  defaultCost: z.union([z.string(), z.number()]).transform(String).nullish(),
})

const entitySchemas = {
  customer: customerImportSchema,
  supplier: supplierImportSchema,
  item: itemImportSchema,
} as const
