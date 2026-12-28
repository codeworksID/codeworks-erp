/**
 * Column-mapping persistence service (plan todo 17).
 *
 * Stores user-saved column-rename maps so the MappingDialog can
 * pre-fill the next import. The renderer is the only writer; the
 * pipeline (`src/main/import/pipeline.ts`) is the consumer — it
 * receives the parsed `mapping` object verbatim as its `mapping`
 * argument.
 *
 * UPSERT semantics: `saveMapping({ name, ... })` looks up an existing
 * row by `name` (the unique column). If found, it replaces
 * `entity`, `file_format`, `mapping_json` (and optionally
 * `created_by_user_id`) but preserves the original `id` + `created_at`
 * so any UI reference (selected row id) stays stable.
 *
 * Validation:
 *   - `name` must be a non-empty, non-whitespace string (service-level;
 *     a DB write without a name would never resolve to a useful row).
 *   - The IPC handler (`import:saveMapping`) enforces the
 *     "at least one mapping entry" rule via its Zod schema — the
 *     plan's QA failure scenario is "saving an empty mapping is
 *     blocked by a Zod-validator in the IPC handler and the UI shows
 *     an error toast". The service accepts any shape; the handler
 *     decides what's a usable save.
 *   - `entity` and `fileFormat` are free strings (the IPC layer
 *     constrains them to the enum literals via Zod).
 *
 * Audit: NOT audited. `import_mappings` is a UX preference (which
 * columns map to which fields for a given file shape) — the audit
 * log carries business-state mutations, not UI configuration.
 */
import { nanoid } from 'nanoid'
import { getDb } from '../db/connection'

/** Public mapping shape — what the pipeline.ts `mapping` argument takes. */
export type ColumnMapping = Readonly<Record<string, string>>

/** Persisted + returned shape from every service call. */
export interface ImportMapping {
  readonly id: string
  readonly name: string
  readonly entity: string
  readonly fileFormat: string
  readonly mapping: ColumnMapping
  readonly createdByUserId: string | null
  readonly createdAt: number
}

/** Internal snake_case row as stored in SQLite. */
interface ImportMappingRow {
  id: string
  name: string
  entity: string
  file_format: string
  mapping_json: string
  created_by_user_id: string | null
  created_at: number
}

const COLUMNS = 'id, name, entity, file_format, mapping_json, created_by_user_id, created_at'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function toShape(row: ImportMappingRow): ImportMapping {
  let parsed: Record<string, string> = {}
  try {
    const raw: unknown = JSON.parse(row.mapping_json)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, string>
    }
  } catch {
    // Corrupt mapping_json — surface as empty rather than throwing so a
    // stale row in the dropdown still loads. The user can delete + re-save.
    parsed = {}
  }
  return {
    id: row.id,
    name: row.name,
    entity: row.entity,
    fileFormat: row.file_format,
    mapping: parsed,
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
  }
}

export interface SaveMappingArgs {
  readonly name: string
  readonly entity: string
  readonly fileFormat: string
  readonly mapping: ColumnMapping
  readonly createdByUserId: string | null
}

/**
 * Insert or replace a saved mapping by name.
 *
 * Throws `import_mapping_invalid_name` when `name` is empty/whitespace.
 * The IPC handler maps that to a stable `IMPORT_INVALID_INPUT` code.
 */
export function saveMapping(args: SaveMappingArgs): ImportMapping {
  if (!args.name || args.name.trim().length === 0) {
    throw new Error('import_mapping_invalid_name: name must be non-empty')
  }

  const db = getDb()
  const mappingJson = JSON.stringify(args.mapping)
  const trimmedName = args.name.trim()

  const existing = db.prepare('SELECT id FROM import_mappings WHERE name = ?').get(trimmedName) as
    | { id: string }
    | undefined

  if (existing) {
    db.prepare(
      'UPDATE import_mappings SET entity = ?, file_format = ?, mapping_json = ?, created_by_user_id = ? WHERE id = ?'
    ).run(args.entity, args.fileFormat, mappingJson, args.createdByUserId, existing.id)
    const row = db
      .prepare(`SELECT ${COLUMNS} FROM import_mappings WHERE id = ?`)
      .get(existing.id) as ImportMappingRow
    return toShape(row)
  }

  const id = nanoid()
  const now = nowUtc()
  db.prepare(
    'INSERT INTO import_mappings (id, name, entity, file_format, mapping_json, created_by_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, trimmedName, args.entity, args.fileFormat, mappingJson, args.createdByUserId, now)

  const row = db
    .prepare(`SELECT ${COLUMNS} FROM import_mappings WHERE id = ?`)
    .get(id) as ImportMappingRow
  return toShape(row)
}

export interface ListMappingsArgs {
  readonly entity?: string
}

/**
 * List saved mappings sorted by name ASC. When `entity` is given,
 * filters to that entity only.
 */
export function listMappings(args: ListMappingsArgs = {}): ImportMapping[] {
  const db = getDb()
  const rows = (
    args.entity !== undefined
      ? db
          .prepare(`SELECT ${COLUMNS} FROM import_mappings WHERE entity = ? ORDER BY name ASC`)
          .all(args.entity)
      : db.prepare(`SELECT ${COLUMNS} FROM import_mappings ORDER BY name ASC`).all()
  ) as ImportMappingRow[]
  return rows.map(toShape)
}

/** Look up a single mapping by id. Returns null when not found. */
export function getMapping(id: string): ImportMapping | null {
  const db = getDb()
  const row = db.prepare(`SELECT ${COLUMNS} FROM import_mappings WHERE id = ?`).get(id) as
    | ImportMappingRow
    | undefined
  return row ? toShape(row) : null
}

/**
 * Remove a mapping by id. Silent no-op when the id is unknown —
 * the IPC layer treats both as success so the renderer's optimistic
 * delete never gets stuck on a stale id.
 */
export function deleteMapping(id: string): void {
  const db = getDb()
  db.prepare('DELETE FROM import_mappings WHERE id = ?').run(id)
}
