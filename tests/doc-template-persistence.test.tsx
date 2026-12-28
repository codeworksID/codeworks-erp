/**
 * Template config persistence (DB = source of truth) and the designer's
 * dirty-flag / sandboxed preview behaviour.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import {
  DEFAULT_TEMPLATE_CONFIG,
  fetchRemoteTemplateConfig,
  loadTemplateConfig,
  saveTemplateConfig,
} from '../src/renderer/lib/documentTemplateConfig'
import { InvoiceDesignerTab } from '../src/renderer/pages/settings/InvoiceDesignerTab'

const CACHE_KEY = 'erp_doc_template_config_v1'
type W = { api?: Record<string, unknown> }

beforeEach(() => {
  window.localStorage.clear()
})
afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('template config persistence', () => {
  it('saveTemplateConfig surfaces a rejected settings:set and does not update the cache', async () => {
    ;(window as unknown as W).api = {
      setSetting: vi.fn(async () => ({ ok: false, reason: 'forbidden', message: 'admin only' })),
    }
    const res = await saveTemplateConfig(DEFAULT_TEMPLATE_CONFIG)
    expect(res).toEqual({ ok: false, reason: 'admin only' })
    expect(window.localStorage.getItem(CACHE_KEY)).toBeNull()
  })

  it('saveTemplateConfig surfaces a thrown IPC error', async () => {
    ;(window as unknown as W).api = {
      setSetting: vi.fn(async () => {
        throw new Error('ipc_validation_failed')
      }),
    }
    const res = await saveTemplateConfig(DEFAULT_TEMPLATE_CONFIG)
    expect(res.ok).toBe(false)
  })

  it('saveTemplateConfig validates before writing', async () => {
    const setSetting = vi.fn(async () => ({ ok: true }))
    ;(window as unknown as W).api = { setSetting }
    const bad = {
      ...DEFAULT_TEMPLATE_CONFIG,
      styling: { ...DEFAULT_TEMPLATE_CONFIG.styling, primaryColor: 'red' },
    }
    const res = await saveTemplateConfig(bad)
    expect(res.ok).toBe(false)
    expect(setSetting).not.toHaveBeenCalled()
  })

  it('saveTemplateConfig writes the DB first, then the cache', async () => {
    const setSetting = vi.fn(async () => ({ ok: true }))
    ;(window as unknown as W).api = { setSetting }
    const res = await saveTemplateConfig(DEFAULT_TEMPLATE_CONFIG)
    expect(res).toEqual({ ok: true })
    expect(setSetting).toHaveBeenCalledWith({
      key: 'doc_template_config',
      value: JSON.stringify(DEFAULT_TEMPLATE_CONFIG),
    })
    expect(window.localStorage.getItem(CACHE_KEY)).not.toBeNull()
  })

  it('fetchRemoteTemplateConfig validates the DB value (unsafe logo dropped)', async () => {
    const stored = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'DB Co', logoUrl: 'javascript:x' },
    }
    ;(window as unknown as W).api = {
      getSettings: vi.fn(async () => ({
        ok: true,
        settings: [{ key: 'doc_template_config', value: JSON.stringify(stored), updatedAt: 0 }],
      })),
    }
    const cfg = await fetchRemoteTemplateConfig()
    expect(cfg.company.name).toBe('DB Co')
    expect(cfg.company.logoUrl).toBeNull()
  })

  it('loadTemplateConfig survives a throwing localStorage', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    expect(loadTemplateConfig()).toEqual(DEFAULT_TEMPLATE_CONFIG)
    spy.mockRestore()
  })
})

describe('InvoiceDesignerTab', () => {
  it('does not overwrite user edits when the remote fetch resolves late', async () => {
    let resolveSettings: (v: unknown) => void = () => {}
    const remote = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'REMOTE NAME' },
    }
    ;(window as unknown as W).api = {
      getSettings: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSettings = resolve
          })
      ),
      setSetting: vi.fn(async () => ({ ok: true })),
    }
    // First paint comes from the cache (the defaults carry no letterhead).
    window.localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        ...DEFAULT_TEMPLATE_CONFIG,
        company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'CACHED NAME' },
      })
    )
    render(
      <LocaleProvider initialLocale="en">
        <InvoiceDesignerTab />
      </LocaleProvider>
    )
    const nameInput = screen.getByDisplayValue('CACHED NAME')
    fireEvent.change(nameInput, { target: { value: 'MY EDIT' } })

    resolveSettings({
      ok: true,
      settings: [{ key: 'doc_template_config', value: JSON.stringify(remote), updatedAt: 0 }],
    })
    await waitFor(() => expect((window as unknown as W).api?.getSettings).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.getByDisplayValue('MY EDIT')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('REMOTE NAME')).toBeNull()
  })

  it('applies the remote config when the user has not edited anything', async () => {
    const remote = {
      ...DEFAULT_TEMPLATE_CONFIG,
      company: { ...DEFAULT_TEMPLATE_CONFIG.company, name: 'REMOTE NAME' },
    }
    ;(window as unknown as W).api = {
      getSettings: vi.fn(async () => ({
        ok: true,
        settings: [{ key: 'doc_template_config', value: JSON.stringify(remote), updatedAt: 0 }],
      })),
    }
    render(
      <LocaleProvider initialLocale="en">
        <InvoiceDesignerTab />
      </LocaleProvider>
    )
    const firstFrame = screen.getByTestId('doc-designer-preview-iframe')
    expect(await screen.findByDisplayValue('REMOTE NAME')).toBeInTheDocument()
    // The late design gets a fresh frame: swapping srcdoc inside the first
    // one while it is still loading can leave the preview blank.
    const frame = screen.getByTestId('doc-designer-preview-iframe')
    expect(frame).not.toBe(firstFrame)
    expect(frame.getAttribute('srcdoc')).toContain('REMOTE NAME')
  })

  it('renders the live preview in a script-less sandboxed iframe', () => {
    ;(window as unknown as W).api = { getSettings: vi.fn(async () => ({ ok: true, settings: [] })) }
    render(
      <LocaleProvider initialLocale="en">
        <InvoiceDesignerTab />
      </LocaleProvider>
    )
    const iframe = screen.getByTestId('doc-designer-preview-iframe')
    expect(iframe.getAttribute('sandbox')).toBe('')
    expect(iframe.getAttribute('srcdoc')).toContain('<!DOCTYPE html>')
  })
})
