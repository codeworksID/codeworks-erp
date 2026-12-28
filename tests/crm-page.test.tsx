/**
 * CrmPage: the pipeline shows the stages and their open deals, a refused
 * win is explained in plain words, and an edit sends only what changed of
 * the fields that main may refuse.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { CrmPage } from '../src/renderer/pages/crm/CrmPage'
import { changedOnly } from '../src/renderer/pages/crm/kit'
import type { CrmDeal, CrmStage } from '../src/shared/ipc-modules/crm'

type W = { api?: Record<string, unknown> }

const stage = (id: string, systemKey: string | null, name: string | null): CrmStage => ({
  id,
  systemKey,
  name,
  sortOrder: 0,
  isActive: true,
  openDeals: 0,
})
const DEAL: CrmDeal = {
  id: 'd1',
  title: 'Office chairs',
  leadId: null,
  leadName: null,
  customerId: null,
  customerName: null,
  stageId: 's2',
  stageKey: null,
  stageName: 'Demo',
  status: 'open',
  expectedValue: '1500000.0000',
  expectedCloseDate: null,
  probability: 50,
  lostReason: null,
  quoteId: null,
  quoteNumber: null,
  closedAt: null,
  ownerUserId: 'u1',
  ownerName: 'Rina',
  note: null,
  createdAt: 0,
  updatedAt: 0,
}

function setApi(answers: Record<string, unknown>) {
  const call = vi.fn(async (channel: string, _request: unknown) => {
    if (channel in answers) return answers[channel]
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = { call }
  return call
}

function mount() {
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <CrmPage />
      </ToastRoot>
    </LocaleProvider>
  )
}

afterEach(() => {
  delete (window as unknown as W).api
})

const BOARD = {
  'crm:listStages': { ok: true, stages: [stage('s1', 'new', null), stage('s2', null, 'Demo')] },
  'crm:listDeals': { ok: true, deals: [DEAL] },
}

describe('CrmPage', () => {
  it('shows each stage with its open deals', async () => {
    const call = setApi(BOARD)
    mount()
    expect(await screen.findByTestId('crm-stage-s1')).toHaveTextContent('New')
    expect(screen.getByTestId('crm-stage-s2')).toHaveTextContent('Demo')
    await waitFor(() =>
      expect(screen.getByTestId('crm-stage-s2')).toHaveTextContent('Office chairs')
    )
    expect(screen.getByTestId('crm-stage-s1')).not.toHaveTextContent('Office chairs')
    expect(call).toHaveBeenCalledWith('crm:listDeals', { status: 'open' })
  })

  it('explains why a deal without a customer cannot be won', async () => {
    const call = setApi({
      ...BOARD,
      'crm:winDeal': { ok: false, code: 'CRM_INVALID_INPUT', message: 'customer_required: d1' },
    })
    mount()
    fireEvent.click(await screen.findByTestId('crm-win-d1'))
    fireEvent.click(await screen.findByTestId('crm-win-confirm'))
    expect(await screen.findByText(/needs a customer or a lead/)).toBeInTheDocument()
    expect(call).toHaveBeenCalledWith('crm:winDeal', { id: 'd1', createQuote: true })
  })

  it('runs a row button from the keyboard without opening the row', async () => {
    setApi({
      ...BOARD,
      'crm:listLeads': {
        ok: true,
        leads: [
          {
            id: 'l1',
            contactName: 'Sari',
            company: null,
            email: null,
            phone: null,
            source: null,
            status: 'new',
            note: null,
            customerId: null,
            ownerUserId: 'u1',
            ownerName: 'Rina',
            openDeals: 0,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      },
    })
    mount()
    const user = userEvent.setup()
    await user.click(screen.getByTestId('crm-tab-leads'))
    const remove = await screen.findByTestId('crm-lead-delete-l1')
    remove.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('Delete this lead?')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-lead-dialog')).toBeNull()
  })
})

describe('changedOnly', () => {
  it('sends everything for a new record and only changes for an edit', () => {
    const next = { leadId: 'l1', customerId: null, lines: [{ qty: '1' }] }
    expect(changedOnly(next, null)).toEqual(next)
    expect(changedOnly(next, { leadId: 'l1', customerId: 'c1', lines: [{ qty: '1' }] })).toEqual({
      customerId: null,
    })
  })
})
