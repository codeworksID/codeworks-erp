import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { MappingDialog } from '../src/renderer/import/MappingDialog'
import { TemplateDownloadButton } from '../src/renderer/import/TemplateDownloadButton'
import {
  downloadCsvTemplate,
  downloadExcelTemplate,
  IMPORT_TEMPLATES,
} from '../src/renderer/import/templateUtils'

describe('Excel & CSV Template Generation (templateUtils)', () => {
  it('defines structured templates for customer, supplier, and item', () => {
    expect(IMPORT_TEMPLATES.customer.headers).toContain('Code')
    expect(IMPORT_TEMPLATES.customer.headers).toContain('Name')
    expect(IMPORT_TEMPLATES.customer.sampleRows.length).toBeGreaterThan(0)

    expect(IMPORT_TEMPLATES.supplier.headers).toContain('Code')
    expect(IMPORT_TEMPLATES.supplier.headers).toContain('Name')
    expect(IMPORT_TEMPLATES.supplier.sampleRows.length).toBeGreaterThan(0)

    expect(IMPORT_TEMPLATES.item.headers).toContain('SKU')
    expect(IMPORT_TEMPLATES.item.headers).toContain('Name')
    expect(IMPORT_TEMPLATES.item.headers).toContain('UOM')
    expect(IMPORT_TEMPLATES.item.headers).toContain('Default Cost')
    expect(IMPORT_TEMPLATES.item.sampleRows.length).toBeGreaterThan(0)
  })

  it('generates a valid XLSX workbook structure for items', () => {
    const tpl = IMPORT_TEMPLATES.item
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.json_to_sheet([...tpl.sampleRows], {
      header: [...tpl.headers],
    })
    XLSX.utils.book_append_sheet(wb, ws, tpl.sheetName)

    expect(wb.SheetNames).toContain('Inventory Items')
    const sheet = wb.Sheets['Inventory Items']
    if (!sheet) throw new Error('Inventory Items sheet missing')
    const sheetData = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet)
    expect(sheetData.length).toBe(tpl.sampleRows.length)
    expect(sheetData[0]).toHaveProperty('SKU')
    expect(sheetData[0]).toHaveProperty('Name')
  })

  it('triggers downloadExcelTemplate and downloadCsvTemplate without crashing', () => {
    // Stub URL.createObjectURL and HTMLAnchorElement.prototype.click in jsdom
    const createObjectURLMock = vi.fn(() => 'blob:fake-url')
    const revokeObjectURLMock = vi.fn()
    window.URL.createObjectURL = createObjectURLMock
    window.URL.revokeObjectURL = revokeObjectURLMock

    expect(() => downloadExcelTemplate('item')).not.toThrow()
    expect(createObjectURLMock).toHaveBeenCalled()

    expect(() => downloadCsvTemplate('customer')).not.toThrow()
    expect(createObjectURLMock).toHaveBeenCalledTimes(2)
  })
})

describe('TemplateDownloadButton Component', () => {
  it('renders download button and triggers download', () => {
    const createObjectURLMock = vi.fn(() => 'blob:fake-url')
    window.URL.createObjectURL = createObjectURLMock

    render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <TemplateDownloadButton entity="item" showCsvOption={false} />
        </ToastRoot>
      </LocaleProvider>
    )

    const btn = screen.getByRole('button', { name: /Template/i })
    expect(btn).toBeInTheDocument()
    fireEvent.click(btn)

    expect(createObjectURLMock).toHaveBeenCalled()
  })
})

describe('MappingDialog with Template Helper', () => {
  it('renders Download Import Template section inside MappingDialog', () => {
    render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <MappingDialog
            open={true}
            onOpenChange={() => {}}
            entity="item"
            file={{
              path: '/path/to/test.xlsx',
              format: 'xlsx',
              headers: ['SKU', 'Name', 'UOM', 'Default Cost'],
            }}
            onImportComplete={() => {}}
          />
        </ToastRoot>
      </LocaleProvider>
    )

    expect(screen.getByText('Download import template')).toBeInTheDocument()
    expect(
      screen.getByText('Download the pre-formatted Excel (.xlsx) file with sample item rows.')
    ).toBeInTheDocument()
  })
})
