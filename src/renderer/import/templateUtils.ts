import { saveFile } from '@renderer/lib/saveFile'
import { baseCurrency } from '@renderer/state/Region'
import type { ImportEntity } from '@shared/ipc'
import * as XLSX from 'xlsx'

export interface TemplateDefinition {
  readonly fileName: string
  readonly sheetName: string
  readonly headers: readonly string[]
  readonly sampleRows: ReadonlyArray<Record<string, string | number>>
  readonly description: string
}

/** i18n key for the entity noun shown in import UI copy ("customer", "pelanggan"…). */
export const IMPORT_ENTITY_KEY: Record<ImportEntity, string> = {
  customer: 'import.entity.customer',
  supplier: 'import.entity.supplier',
  item: 'import.entity.item',
}

/**
 * Template definitions. Headers and sheet names stay English on purpose:
 * the headers are matched against the import field keys (see MappingDialog
 * auto-suggest). Sample rows are Indonesian businesses so the expected
 * shape is clear (NPWP, phone, rupiah amounts). `description` is
 * developer-facing metadata and is not rendered in the UI.
 */
export const IMPORT_TEMPLATES: Record<ImportEntity, TemplateDefinition> = {
  customer: {
    fileName: 'customers_import_template',
    sheetName: 'Customers',
    headers: ['Code', 'Name', 'Email', 'Phone', 'Address', 'Default Currency', 'Tax ID'],
    sampleRows: [
      {
        Code: 'PLG-001',
        Name: 'PT Sinar Jaya Abadi',
        Email: 'keuangan@sinarjaya.co.id',
        Phone: '021-5551234',
        Address: 'Jl. Gatot Subroto No. 12, Jakarta Selatan',
        'Default Currency': baseCurrency(),
        'Tax ID': '0012345678901000',
      },
      {
        Code: 'PLG-002',
        Name: 'CV Maju Bersama',
        Email: 'admin@majubersama.id',
        Phone: '0812-3456-7890',
        Address: 'Jl. Pahlawan No. 45, Surabaya',
        'Default Currency': baseCurrency(),
        'Tax ID': '0023456789012000',
      },
      {
        Code: 'PLG-003',
        Name: 'Toko Berkah',
        Email: 'tokoberkah@example.com',
        Phone: '0857-1122-3344',
        Address: 'Jl. Malioboro No. 8, Yogyakarta',
        'Default Currency': baseCurrency(),
        'Tax ID': '',
      },
    ],
    description: 'Template for importing customer accounts and master details.',
  },
  supplier: {
    fileName: 'suppliers_import_template',
    sheetName: 'Suppliers',
    headers: ['Code', 'Name', 'Email', 'Phone', 'Address', 'Default Currency', 'Tax ID'],
    sampleRows: [
      {
        Code: 'PMS-001',
        Name: 'PT Sumber Bahan Makmur',
        Email: 'sales@sumberbahan.co.id',
        Phone: '021-4445566',
        Address: 'Kawasan Industri Pulogadung Blok C3, Jakarta Timur',
        'Default Currency': baseCurrency(),
        'Tax ID': '0034567890123000',
      },
      {
        Code: 'PMS-002',
        Name: 'CV Kemasan Nusantara',
        Email: 'order@kemasannusantara.id',
        Phone: '022-7778899',
        Address: 'Jl. Soekarno-Hatta No. 210, Bandung',
        'Default Currency': baseCurrency(),
        'Tax ID': '0045678901234000',
      },
      {
        Code: 'PMS-003',
        Name: 'UD Sentosa Elektrik',
        Email: 'sentosa.elektrik@example.com',
        Phone: '0813-9988-7766',
        Address: 'Jl. Gajah Mada No. 77, Semarang',
        'Default Currency': baseCurrency(),
        'Tax ID': '',
      },
    ],
    description: 'Template for importing vendors and supplier master records.',
  },
  item: {
    fileName: 'inventory_items_import_template',
    sheetName: 'Inventory Items',
    headers: ['SKU', 'Name', 'UOM', 'Default Cost'],
    sampleRows: [
      { SKU: 'BRG-001', Name: 'Kopi Bubuk Arabika 250 g', UOM: 'pcs', 'Default Cost': 45000 },
      { SKU: 'BRG-002', Name: 'Gula Pasir 1 kg', UOM: 'kg', 'Default Cost': 16500 },
      { SKU: 'BRG-003', Name: 'Kabel NYM 2x1,5 mm', UOM: 'roll', 'Default Cost': 385000 },
      { SKU: 'BRG-004', Name: 'Kardus Packing 40x30x30', UOM: 'pcs', 'Default Cost': 4500 },
    ],
    description: 'Template for importing catalog items and default purchasing costs.',
  },
}

/**
 * Trigger download of an Excel (.xlsx) template file in the user's browser / Electron window.
 */
export function downloadExcelTemplate(entity: ImportEntity): Promise<boolean> {
  const tpl = IMPORT_TEMPLATES[entity]
  if (!tpl) return Promise.resolve(false)

  // Create workbook and worksheet with sample data
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.json_to_sheet([...tpl.sampleRows], {
    header: [...tpl.headers],
  })

  // Format column widths nicely so opening Excel looks polished
  ws['!cols'] = tpl.headers.map((h) => ({
    wch: Math.max(h.length + 6, 20),
  }))

  XLSX.utils.book_append_sheet(wb, ws, tpl.sheetName)

  // Write array buffer and trigger download via HTML5 Blob
  const u8 = XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
  const blob = new Blob([u8], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  return saveFile(blob, `${tpl.fileName}.xlsx`)
}

/**
 * Trigger download of a CSV template file in the user's browser / Electron window.
 */
export function downloadCsvTemplate(entity: ImportEntity): Promise<boolean> {
  const tpl = IMPORT_TEMPLATES[entity]
  if (!tpl) return Promise.resolve(false)

  // Build CSV string with headers and escaped sample rows
  const headerLine = tpl.headers.join(',')
  const rowsLines = tpl.sampleRows.map((row) =>
    tpl.headers
      .map((h) => {
        const val = String(row[h] ?? '')
        if (val.includes(',') || val.includes('"') || val.includes('\n')) {
          return `"${val.replace(/"/g, '""')}"`
        }
        return val
      })
      .join(',')
  )

  const csvContent = [headerLine, ...rowsLines].join('\n')
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
  return saveFile(blob, `${tpl.fileName}.csv`)
}
