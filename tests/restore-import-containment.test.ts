/**
 * Path containment for restore + import (security remediation, agent A).
 *
 *   - `restore:request` only accepts a snapshot NAME that resolves to a
 *     file directly inside the backups dir (no traversal / absolute /
 *     UNC / drive paths), and the boot re-check rejects outside paths.
 *   - `import:previewRows` / `import:run` only accept an opaque token
 *     minted by `import:pickFile` for a dialog-chosen file.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  _resetPickedFilesForTests,
  handleImportPickFile,
  handleImportPreviewRowsByToken,
  handleImportRunByToken,
  registerPickedFile,
  resolvePickedFile,
} from '../src/main/ipc/import-handler'
import {
  handleRestoreRequest,
  isPathInsideBackups,
  resolveSnapshotInBackups,
} from '../src/main/ipc/restore-handler'

let dir: string
let backups: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'erp-contain-'))
  backups = join(dir, 'backups')
  mkdirSync(backups)
  writeFileSync(join(backups, 'erp-20260905-030000.zip'), 'zip')
  writeFileSync(join(dir, 'outside.zip'), 'zip')
  _resetPickedFilesForTests()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('restore snapshot containment', () => {
  it('resolves a listed snapshot name inside the backups dir', () => {
    const res = resolveSnapshotInBackups(backups, 'erp-20260905-030000.zip')
    expect(res).toEqual({ ok: true, path: join(backups, 'erp-20260905-030000.zip') })
  })

  it.each([
    '../outside.zip',
    '..\\outside.zip',
    'sub/erp.zip',
    'sub\\erp.zip',
    '/etc/passwd.zip',
    'C:\\Windows\\evil.zip',
    'C:evil.zip',
    '\\\\server\\share\\evil.zip',
    '//server/share/evil.zip',
    '.hidden.zip',
    'erp.db',
    '',
  ])('rejects %j', (name) => {
    const res = resolveSnapshotInBackups(backups, name)
    expect(res.ok).toBe(false)
  })

  it('rejects a well-formed name that does not exist', () => {
    expect(resolveSnapshotInBackups(backups, 'erp-20990101-000000.zip')).toEqual({
      ok: false,
      reason: 'snapshot not found',
    })
  })

  it('handleRestoreRequest never writes a marker for a traversal name', async () => {
    const onRequested = vi.fn()
    const res = await handleRestoreRequest(
      { userDataPath: dir, dbPath: join(dir, 'erp.db'), onRequested, backupsDir: backups },
      '../outside.zip'
    )
    expect(res.ok).toBe(false)
    expect(onRequested).not.toHaveBeenCalled()
  })

  it('boot re-check: only paths directly inside the backups dir', () => {
    expect(isPathInsideBackups(backups, join(backups, 'erp-20260905-030000.zip'))).toBe(true)
    expect(isPathInsideBackups(backups, join(dir, 'outside.zip'))).toBe(false)
    expect(isPathInsideBackups(backups, join(backups, 'nested', 'x.zip'))).toBe(false)
  })
})

describe('import picked-file tokens', () => {
  it('pickFile returns an opaque token (not the path) that resolves main-side', async () => {
    const csv = join(dir, 'customers.csv')
    writeFileSync(csv, 'code,name\nC1,Acme\n')
    const res = await handleImportPickFile(
      { entity: 'customer' },
      {
        showOpenDialog: async () => ({ canceled: false, filePaths: [csv] }),
        userDataPath: dir,
      }
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.fileToken).toMatch(/^imp_[0-9a-f]{32}$/)
    expect(res.fileToken).not.toContain(dir)
    expect(res.path).toBe(res.fileToken)
    expect(res.fileName).toBe('customers.csv')
    expect(resolvePickedFile(res.fileToken)).toBe(csv)

    const preview = await handleImportPreviewRowsByToken({
      fileToken: res.fileToken,
      entity: 'customer',
      fileFormat: 'csv',
      mapping: { code: 'code', name: 'name' },
    })
    expect(preview.ok).toBe(true)
  })

  it('raw paths and unknown tokens are rejected by previewRows and run', async () => {
    const csv = join(dir, 'secret.csv')
    writeFileSync(csv, 'code,name\nC1,Acme\n')
    const preview = await handleImportPreviewRowsByToken({
      fileToken: csv,
      entity: 'customer',
      fileFormat: 'csv',
      mapping: {},
    })
    expect(preview).toMatchObject({ ok: false, code: 'IMPORT_FILE_READ_ERROR' })
    const run = await handleImportRunByToken(
      { fileToken: 'imp_deadbeef', entity: 'customer', fileFormat: 'csv', mapping: {} },
      { userDataPath: dir }
    )
    expect(run).toMatchObject({ ok: false, code: 'IMPORT_FILE_READ_ERROR' })
  })

  it('tokens expire after an hour', () => {
    const t0 = 1_000_000
    const token = registerPickedFile('/x/y.csv', t0)
    expect(resolvePickedFile(token, t0 + 59 * 60 * 1000)).toBe('/x/y.csv')
    expect(resolvePickedFile(token, t0 + 61 * 60 * 1000)).toBeNull()
  })
})
