/**
 * DocumentPreviewModal: works without a router, prints through
 * `reports:print` (no window.open), surfaces PDF failures, refreshes the
 * template from the DB, and deep-links to Settings ▸ Document Design.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentPreviewModal } from '../src/renderer/components/document/DocumentPreviewModal'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { DEFAULT_TEMPLATE_CONFIG } from '../src/renderer/lib/documentTemplateConfig'
import { getSampleDocument } from '../src/renderer/lib/documentTemplateEngine'
import { consumeRequestedSettingsTab } from '../src/renderer/lib/navigation'
import { RouteProvider, useRoute } from '../src/renderer/router'

type W = { api?: Record<string, unknown> }

function RouteProbe() {
  const { route } = useRoute()
  return <span data-testid="route-probe">{route}</span>
}

beforeEach(() => {
  window.localStorage.clear()
  ;(window as unknown as W).api = {
    getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
    reportsPrint: vi.fn(async () => ({ ok: true })),
    reportsToPdf: vi.fn(async () => ({ ok: true, path: 'C:/exports/x.pdf' })),
  }
})
afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

function mount(withRouter: boolean) {
  const modal = (
    <DocumentPreviewModal
      open
      onOpenChange={() => {}}
      document={getSampleDocument('sales_invoice')}
    />
  )
  return render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        {withRouter ? (
          <RouteProvider initialRoute="sales">
            <RouteProbe />
            {modal}
          </RouteProvider>
        ) : (
          modal
        )}
      </ToastRoot>
    </LocaleProvider>
  )
}

describe('DocumentPreviewModal', () => {
  it('renders without a RouteProvider and hides the designer link', () => {
    mount(false)
    expect(screen.getByTestId('document-preview-iframe')).toBeInTheDocument()
    expect(screen.queryByTestId('document-preview-open-designer')).toBeNull()
  })

  it('prints via reports:print, never window.open', async () => {
    const open = vi.spyOn(window, 'open')
    mount(false)
    await userEvent.click(screen.getByTestId('document-preview-print'))
    await waitFor(() => expect((window as unknown as W).api?.reportsPrint).toHaveBeenCalledTimes(1))
    const printMock = (window as unknown as W).api?.reportsPrint as ReturnType<typeof vi.fn>
    const arg = printMock.mock.calls[0]?.[0]
    expect(arg.html).toContain('<!DOCTYPE html>')
    expect(open).not.toHaveBeenCalled()
  })

  it('shows a destructive toast with the fallback path when PDF export fails', async () => {
    ;(window as unknown as W).api = {
      ...(window as unknown as W).api,
      reportsToPdf: vi.fn(async () => ({
        ok: false,
        reason: 'pdf_timeout',
        fallbackPath: 'C:/exports/x.html',
      })),
    }
    mount(false)
    await userEvent.click(screen.getByTestId('document-preview-pdf'))
    expect(await screen.findByText(/C:\/exports\/x\.html/)).toBeInTheDocument()
  })

  it('refreshes the template from the DB when opened', async () => {
    const remote = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'FROM DATABASE LTD' },
    }
    ;(window as unknown as W).api = {
      ...(window as unknown as W).api,
      getSettings: vi.fn(async () => ({
        ok: true,
        settings: [{ key: 'doc_template_config', value: JSON.stringify(remote), updatedAt: 0 }],
      })),
    }
    mount(false)
    await waitFor(() =>
      expect(screen.getByTestId('document-preview-iframe').getAttribute('srcdoc')).toContain(
        'FROM DATABASE LTD'
      )
    )
  })

  it('"Edit Design & Logo" opens Settings on the Document Design tab', async () => {
    mount(true)
    await userEvent.click(screen.getByTestId('document-preview-open-designer'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('settings')
    expect(consumeRequestedSettingsTab()).toBe('docDesigner')
  })
})
