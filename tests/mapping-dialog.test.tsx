/**
 * TDD tests for the MappingDialog renderer (plan todo 17).
 *
 * The dialog is the user-facing side of the import pipeline: it
 * fetches headers from the main-process file picker, lets the user
 * pick a target field for each header, and (via IPC) saves the
 * mapping, previews the first 5 rows, and triggers the real import.
 *
 * Contract under test (renderer slice only — the IPC channels are
 * covered by the smoke test in `tests/import-mappings.test.ts`):
 *
 *   1. When opened with a picked file, the dialog renders one row
 *      per detected header with a select showing all target fields
 *      plus a "Not imported" option.
 *   2. Auto-suggest: when a header's normalized name matches a
 *      target field key, the matching option is the selected value.
 *   3. Saving the mapping calls `importSaveMapping` with the right
 *      payload (entity + format + mapping + name).
 *   4. The Run button calls `importRun` with the chosen mapping.
 *   5. The Preview button calls `importPreviewRows` and renders the
 *      returned rows.
 *
 * Why we mock `window.api` rather than mount a real preload: the
 * dialog depends on the typed IPC bridge; injecting a fake
 * `window.api` object lets us assert what the dialog SENDS over the
 * wire without booting Electron.
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { MappingDialog } from '../src/renderer/import/MappingDialog'
import type { ErpApi } from '../src/shared/erp-api'

/**
 * Subset of ErpApi — only the channels the dialog exercises. The
 * fake satisfies `ErpApi['importXxx']` so `window.api = fake`
 * typechecks without a cast at the assignment site.
 */
function buildFakeApi(): ErpApi {
  const fake = {
    importSaveMapping: vi.fn(async () => ({
      ok: true as const,
      mapping: {
        id: 'm1',
        name: 'Test',
        entity: 'customer' as const,
        fileFormat: 'xlsx' as const,
        mapping: {},
        createdByUserId: null,
        createdAt: 1,
      },
    })),
    importListMappings: vi.fn(async () => ({ ok: true as const, mappings: [] })),
    importDeleteMapping: vi.fn(async () => ({ ok: true as const })),
    importRun: vi.fn(async () => ({
      ok: true as const,
      runId: 'r1',
      rowsTotal: 2,
      rowsOk: 2,
      rowsFailed: 0,
      failedRows: [],
      dryRun: false,
    })),
    importPreviewRows: vi.fn(async () => ({
      ok: true as const,
      headers: ['code', 'name'],
      rows: [
        { code: 'C1', name: 'Alice' },
        { code: 'C2', name: 'Bob' },
      ],
    })),
    importPickFile: vi.fn(async () => ({
      ok: true as const,
      path: '/tmp/test.xlsx',
      format: 'xlsx' as const,
      headers: ['code', 'name', 'email'],
    })),
  }
  return fake as unknown as ErpApi
}

function mountDialog(
  opts: {
    file?: { path: string; format: 'xlsx' | 'csv' | 'json'; headers: string[] } | null
    api?: ErpApi
  } = {}
) {
  const api = opts.api ?? buildFakeApi()
  // Merge into the existing jsdom `window` (don't replace it — that
  // strips getComputedStyle + matchMedia that Radix needs at mount).
  const w = window as Window & { api?: ErpApi }
  w.api = api
  const onOpenChange = vi.fn()
  const onImportComplete = vi.fn()
  const utils = render(
    <LocaleProvider initialLocale="en">
      <MappingDialog
        open
        onOpenChange={onOpenChange}
        entity="customer"
        file={opts.file ?? null}
        onImportComplete={onImportComplete}
      />
    </LocaleProvider>
  )
  return { api, onOpenChange, onImportComplete, ...utils }
}

describe('MappingDialog (todo 17 — column-mapping UI)', () => {
  it('renders nothing useful when no file has been picked yet', () => {
    mountDialog()
    // Body shows a "pick a file" empty state, no headers.
    expect(screen.queryByTestId('mapping-row-code')).toBeNull()
  })

  it('renders one row per detected header once a file is provided', () => {
    mountDialog({
      file: {
        path: '/tmp/acme.xlsx',
        format: 'xlsx',
        headers: ['code', 'name', 'email'],
      },
    })
    expect(screen.getByTestId('mapping-row-code')).toBeInTheDocument()
    expect(screen.getByTestId('mapping-row-name')).toBeInTheDocument()
    expect(screen.getByTestId('mapping-row-email')).toBeInTheDocument()
  })

  it('auto-suggests a header → field match when the header matches a target field key (case-insensitive)', () => {
    mountDialog({
      file: {
        path: '/tmp/acme.xlsx',
        format: 'xlsx',
        headers: ['CODE', 'FullName', 'Email_Addr'],
      },
    })
    // Radix Select's trigger doesn't expose a `value` attribute on the
    // <button role="combobox">; the selected option label is rendered
    // inside the trigger's child <span>. For the matching header
    // ("CODE" → "Code" label), the trigger should show "Code". For
    // the non-matching header ("FullName"), the trigger shows the
    // "Not imported" label.
    expect(
      within(screen.getByTestId('mapping-row-CODE')).getByRole('combobox').textContent
    ).toContain('Code')

    expect(
      within(screen.getByTestId('mapping-row-FullName')).getByRole('combobox').textContent
    ).toContain('Not imported')
  })

  it('Save mapping button calls importSaveMapping with the chosen mapping + entity + format', async () => {
    const { api } = mountDialog({
      file: {
        path: '/tmp/acme.xlsx',
        format: 'xlsx',
        headers: ['code', 'name'],
      },
    })

    // Fill a mapping name (auto-suggest already maps code→code and
    // name→name so the cleanedMapping has at least one entry).
    const nameInput = screen.getByTestId('mapping-name-input') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: 'Acme mapping' } })

    fireEvent.click(screen.getByTestId('mapping-save-button'))

    // Allow the promise microtask chain to flush.
    await Promise.resolve()
    await Promise.resolve()

    expect(api.importSaveMapping).toHaveBeenCalledTimes(1)
    expect(api.importSaveMapping).toHaveBeenCalledWith({
      name: 'Acme mapping',
      entity: 'customer',
      fileFormat: 'xlsx',
      mapping: { code: 'code', name: 'name' },
    })
  })

  it('Preview button calls importPreviewRows and renders the returned rows', async () => {
    const { api } = mountDialog({
      file: {
        path: '/tmp/acme.xlsx',
        format: 'xlsx',
        headers: ['code', 'name'],
      },
    })

    fireEvent.click(screen.getByTestId('mapping-preview-button'))
    // findBy* waits for React to commit the state update + re-render.
    const row0 = await screen.findByTestId('mapping-preview-row-0')

    expect(api.importPreviewRows).toHaveBeenCalledTimes(1)
    expect(api.importPreviewRows).toHaveBeenCalledWith({
      // The picked-file token is passed back verbatim as `fileToken`.
      fileToken: '/tmp/acme.xlsx',
      entity: 'customer',
      fileFormat: 'xlsx',
      // auto-suggest populates this from the headers above.
      mapping: { code: 'code', name: 'name' },
      limit: 5,
    })
    expect(row0).toHaveTextContent('C1')
    expect(row0).toHaveTextContent('Alice')
  })

  it('Run button calls importRun with the chosen mapping and closes on success', async () => {
    const { api, onImportComplete } = mountDialog({
      file: {
        path: '/tmp/acme.xlsx',
        format: 'xlsx',
        headers: ['code', 'name'],
      },
    })

    fireEvent.click(screen.getByTestId('mapping-run-button'))
    await Promise.resolve()
    await Promise.resolve()

    expect(api.importRun).toHaveBeenCalledTimes(1)
    expect(api.importRun).toHaveBeenCalledWith({
      // The picked-file token is passed back verbatim as `fileToken`.
      fileToken: '/tmp/acme.xlsx',
      entity: 'customer',
      fileFormat: 'xlsx',
      mapping: { code: 'code', name: 'name' },
      dryRun: false,
    })
    expect(onImportComplete).toHaveBeenCalled()
  })

  it('a run with failed rows lists them and stays open (UAT-07/08)', async () => {
    const api = buildFakeApi()
    ;(api.importRun as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      runId: 'r2',
      rowsTotal: 3,
      rowsOk: 2,
      rowsFailed: 1,
      failedRows: [{ rowIndex: 3, reason: 'code: "IMP-001" already exists', raw: {} }],
      dryRun: false,
    })
    const { onOpenChange, onImportComplete } = mountDialog({
      api,
      file: { path: '/tmp/acme.csv', format: 'csv', headers: ['code', 'name'] },
    })

    fireEvent.click(screen.getByTestId('mapping-run-button'))
    const list = await screen.findByTestId('mapping-failed-rows')
    expect(list).toHaveTextContent('Row 3: code: "IMP-001" already exists')
    expect(screen.getByTestId('mapping-result')).toHaveTextContent('2/3 rows imported, 1 failed')
    expect(onImportComplete).toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('Dry run button calls importRun with dryRun:true', async () => {
    const { api } = mountDialog({
      file: {
        path: '/tmp/acme.xlsx',
        format: 'xlsx',
        headers: ['code'],
      },
    })

    fireEvent.click(screen.getByTestId('mapping-dry-run-button'))
    await Promise.resolve()
    await Promise.resolve()

    expect(api.importRun).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }))
  })

  it('renders an error banner when the run result is ok:false', async () => {
    // Build a fresh fake where importRun returns an error envelope.
    // We can't reassign `api.importRun` because ErpApi's properties
    // are readonly; build the failing variant directly.
    const failing = {
      ...buildFakeApi(),
      importRun: vi.fn(async () => ({
        ok: false as const,
        code: 'IMPORT_TRANSACTION_FAILED' as const,
        message: 'synthetic failure',
        runId: 'r1',
      })),
    } as unknown as ErpApi
    mountDialog({
      api: failing,
      file: { path: '/tmp/acme.xlsx', format: 'xlsx', headers: ['code'] },
    })

    fireEvent.click(screen.getByTestId('mapping-run-button'))
    const banner = await screen.findByTestId('mapping-error')
    expect(banner).toHaveTextContent(/synthetic failure/i)
  })
})
