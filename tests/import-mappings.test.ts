/**
 * TDD tests for the import_mappings service (plan todo 17).
 *
 * The mappings table is the persistence side of the column-mapping
 * UI: every time a user finalizes a header-to-field mapping in the
 * MappingDialog, we call `saveMapping(...)` so the next import of the
 * same file format against the same entity can be auto-populated.
 *
 * Contract under test:
 *
 *   1. `saveMapping({ name, entity, fileFormat, mapping })` inserts a
 *      new row with `created_by_user_id = NULL` (V1: pre-auth).
 *      `mapping_json` is the JSON-stringified column map.
 *   2. `saveMapping({ name: existingName, ... })` UPSERTS — the same
 *      `name` is unique, so re-saving replaces the existing row's
 *      mapping_json + entity + file_format, but keeps the original id
 *      (so the UI's selected-id reference stays stable).
 *   3. `listMappings()` returns ALL rows sorted by name ASC.
 *   4. `listMappings({ entity: 'customer' })` filters to one entity.
 *   5. `deleteMapping(id)` removes the row.
 *   6. `getMapping(id)` returns a single row (or null), parsing
 *      `mapping_json` back into the typed `Record<string, string>`.
 *
 * Why we test against `applyMigrations(getDb(), resolve('./drizzle'))`
 * (not a hand-rolled `CREATE TABLE`): the FK from `created_by_user_id`
 * to `users.id` is part of the schema we ship — the test exercises
 * the real migration path so a future schema drift is caught here.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { deleteMapping, getMapping, listMappings, saveMapping } from '../src/main/import/mappings'

describe('import_mappings service (todo 17 — column-mapping persistence)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    // Apply the real migrations so the FK to users.id resolves.
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(() => {
    closeDb()
  })

  it('saveMapping persists a new mapping row + returns it with parsed mapping', () => {
    const saved = saveMapping({
      name: 'Acme customers xlsx',
      entity: 'customer',
      fileFormat: 'xlsx',
      mapping: { CustomerID: 'code', FullName: 'name', Email: 'email' },
      createdByUserId: null,
    })

    expect(saved.id).toBeTruthy()
    expect(saved.name).toBe('Acme customers xlsx')
    expect(saved.entity).toBe('customer')
    expect(saved.fileFormat).toBe('xlsx')
    expect(saved.mapping).toEqual({
      CustomerID: 'code',
      FullName: 'name',
      Email: 'email',
    })
    expect(saved.createdAt).toBeGreaterThan(0)

    const row = getDb()
      .prepare('SELECT mapping_json FROM import_mappings WHERE id = ?')
      .get(saved.id) as { mapping_json: string }
    expect(JSON.parse(row.mapping_json)).toEqual({
      CustomerID: 'code',
      FullName: 'name',
      Email: 'email',
    })
  })

  it('saveMapping UPSERTS by name — re-saving replaces mapping_json + entity but keeps the same id', () => {
    const first = saveMapping({
      name: 'Weekly import',
      entity: 'customer',
      fileFormat: 'csv',
      mapping: { code: 'code', name: 'name' },
      createdByUserId: null,
    })

    const second = saveMapping({
      name: 'Weekly import',
      entity: 'supplier',
      fileFormat: 'xlsx',
      mapping: { SupplierCode: 'code', SupplierName: 'name' },
      createdByUserId: null,
    })

    expect(second.id).toBe(first.id)
    expect(second.entity).toBe('supplier')
    expect(second.fileFormat).toBe('xlsx')
    expect(second.mapping).toEqual({
      SupplierCode: 'code',
      SupplierName: 'name',
    })

    const all = listMappings()
    expect(all).toHaveLength(1)
    expect(all[0]?.id).toBe(first.id)
  })

  it('listMappings returns all rows sorted by name ASC', () => {
    saveMapping({
      name: 'z-last',
      entity: 'item',
      fileFormat: 'csv',
      mapping: {},
      createdByUserId: null,
    })
    saveMapping({
      name: 'a-first',
      entity: 'customer',
      fileFormat: 'xlsx',
      mapping: {},
      createdByUserId: null,
    })
    saveMapping({
      name: 'm-middle',
      entity: 'supplier',
      fileFormat: 'json',
      mapping: {},
      createdByUserId: null,
    })

    const all = listMappings()
    expect(all.map((m) => m.name)).toEqual(['a-first', 'm-middle', 'z-last'])
  })

  it('listMappings filters by entity when given', () => {
    saveMapping({
      name: 'cust1',
      entity: 'customer',
      fileFormat: 'xlsx',
      mapping: {},
      createdByUserId: null,
    })
    saveMapping({
      name: 'supp1',
      entity: 'supplier',
      fileFormat: 'xlsx',
      mapping: {},
      createdByUserId: null,
    })
    saveMapping({
      name: 'cust2',
      entity: 'customer',
      fileFormat: 'csv',
      mapping: {},
      createdByUserId: null,
    })

    expect(listMappings({ entity: 'customer' }).map((m) => m.name)).toEqual(['cust1', 'cust2'])
    expect(listMappings({ entity: 'supplier' }).map((m) => m.name)).toEqual(['supp1'])
    expect(listMappings({ entity: 'item' })).toEqual([])
  })

  it('deleteMapping removes the row', () => {
    const saved = saveMapping({
      name: 'to-delete',
      entity: 'customer',
      fileFormat: 'xlsx',
      mapping: { A: 'code' },
      createdByUserId: null,
    })

    deleteMapping(saved.id)
    expect(getMapping(saved.id)).toBeNull()
    expect(listMappings()).toEqual([])
  })

  it('deleteMapping of an unknown id is a silent no-op (not an error)', () => {
    expect(() => deleteMapping('does-not-exist')).not.toThrow()
  })

  it('getMapping returns null for an unknown id', () => {
    expect(getMapping('does-not-exist')).toBeNull()
  })

  it('saveMapping rejects whitespace-only name', () => {
    expect(() =>
      saveMapping({
        name: '   ',
        entity: 'customer',
        fileFormat: 'xlsx',
        mapping: { code: 'code' },
        createdByUserId: null,
      })
    ).toThrow(/name/i)
  })
})
