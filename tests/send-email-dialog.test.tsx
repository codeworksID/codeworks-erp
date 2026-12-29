/** Send dialog, email button and history (plan e-invoicing, TODO 10). */
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EmailButton } from '../src/renderer/components/mail/EmailButton'
import { MailLogList } from '../src/renderer/components/mail/MailLogList'
import { SendEmailDialog } from '../src/renderer/components/mail/SendEmailDialog'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import type { ErpApi } from '../src/shared/erp-api'

type Reply = unknown | (() => Promise<unknown>)
const replies: Record<string, Reply> = {}
const call = vi.fn(async (channel: string, _payload: unknown) => {
  const reply = replies[channel]
  return typeof reply === 'function' ? await reply() : reply
})

function show(node: React.ReactNode) {
  ;(window as Window & { api?: ErpApi }).api = {
    call,
    getCompanyProfile: async () => ({ ok: true, profile: { name: 'Kita GmbH' } }),
  } as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>{node}</ToastRoot>
    </LocaleProvider>
  )
}

const TARGET = {
  documentType: 'sales_invoice' as const,
  documentId: 'inv-1',
  documentNumber: 'INV/2027/001',
  defaultTo: 'ap@muster.example',
  canAttachEinvoice: true,
}
const ROW = {
  id: 'log-1',
  documentType: 'sales_invoice',
  documentId: 'inv-1',
  to: ['ap@muster.example'],
  cc: [],
  subject: 'Invoice INV/2027/001',
  attachments: [],
  status: 'failed',
  error: 'mail_send_failed: 550 mailbox full',
  sentByUserId: 'u-1',
  sentByUsername: 'rina',
  createdAt: 1_800_000_000,
}
const submit = () => screen.getByTestId('send-email-submit') as HTMLButtonElement
const sends = () => call.mock.calls.filter(([c]) => c === 'mail:send').map(([, p]) => p)

describe('sending documents by email', () => {
  beforeEach(() => {
    call.mockClear()
    replies['einvoice:getConfig'] = { ok: true, config: { defaultFormat: 'pint-sg' } }
    replies['mail:status'] = { ok: true, configured: true, enabled: true, fromAddress: 'a@b.c' }
    replies['mail:listLog'] = { ok: true, log: [] }
  })

  it('sends the document with its recipients, texts, HTML and e-invoice', async () => {
    replies['mail:send'] = { ok: true, log: { ...ROW, status: 'sent', error: null } }
    const onOpenChange = vi.fn()
    show(
      <SendEmailDialog
        {...TARGET}
        open
        onOpenChange={onOpenChange}
        getHtml={async () => '<p>doc</p>'}
      />
    )
    expect((await screen.findByTestId('send-email-to-chip')).textContent).toBe('ap@muster.example')
    await userEvent.type(screen.getByTestId('send-email-to'), 'two@muster.example,')
    expect(screen.getAllByTestId('send-email-to-chip')).toHaveLength(2)
    await userEvent.type(screen.getByTestId('send-email-cc'), 'boss@muster.example')
    await userEvent.click(screen.getByTestId('send-email-attach'))
    // Leaving the field must not add a chip: it would move the form under the click.
    expect(screen.queryByTestId('send-email-cc-chip')).toBeNull()
    expect((screen.getByTestId('send-email-attach') as HTMLInputElement).checked).toBe(true)
    await userEvent.click(submit())
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(sends()).toEqual([
      {
        documentType: 'sales_invoice',
        documentId: 'inv-1',
        to: ['ap@muster.example', 'two@muster.example'],
        cc: ['boss@muster.example'],
        subject: 'Invoice INV/2027/001 from Kita GmbH',
        body: 'Hello,\n\nPlease find the document attached.\n\nKind regards,\nKita GmbH',
        html: '<p>doc</p>',
        attachEinvoice: true,
        format: 'pint-sg',
      },
    ])
  })

  it('refuses a wrong address without calling main', async () => {
    show(
      <SendEmailDialog
        {...TARGET}
        defaultTo={null}
        open
        onOpenChange={() => undefined}
        getHtml={() => ''}
      />
    )
    await userEvent.type(await screen.findByTestId('send-email-to'), 'nope')
    await userEvent.click(submit())
    expect(screen.getByRole('alert').textContent).toBe('Check the email address.')
    expect(sends()).toEqual([])
  })

  it('stays open while sending, then shows a timeout with the warning', async () => {
    let finish: (reply: unknown) => void = () => undefined
    replies['mail:send'] = () => new Promise((resolve) => (finish = resolve))
    const onOpenChange = vi.fn()
    show(
      <SendEmailDialog {...TARGET} open onOpenChange={onOpenChange} getHtml={() => '<p>x</p>'} />
    )
    await screen.findByTestId('send-email-to')
    await userEvent.click(submit())
    await waitFor(() => expect(sends()).toHaveLength(1))
    expect(submit().disabled).toBe(true)
    await userEvent.keyboard('{Escape}')
    expect(onOpenChange).not.toHaveBeenCalled()
    await act(async () =>
      finish({
        ok: false,
        code: 'MAIL_SEND_FAILED',
        message: 'mail_send_failed: timeout: the mail server did not finish within 30 s',
        logId: 'log-1',
      })
    )
    const text = (await screen.findByTestId('send-email-error')).textContent ?? ''
    expect(text).toContain('The mail server did not accept the email')
    expect(text).toContain('Check the recipient before resending.')
    expect(submit().disabled).toBe(false)
  })

  it('lists the e-invoice issues of a refused attachment', async () => {
    replies['mail:send'] = {
      ok: false,
      code: 'EINVOICE_INVALID',
      message: 'einvoice_invalid: 1',
      issues: [{ rule: 'BR-11', severity: 'error', field: 'BT-55', message: 'x' }],
    }
    show(<SendEmailDialog {...TARGET} open onOpenChange={() => undefined} getHtml={() => '<p/>'} />)
    await screen.findByTestId('send-email-to')
    await userEvent.click(submit())
    expect((await screen.findByTestId('einvoice-issue-BR-11')).textContent).toContain(
      'Choose the country of the customer.'
    )
  })

  it('disables the button with a reason until email is set up', async () => {
    replies['mail:status'] = { ok: true, configured: false, enabled: false, fromAddress: null }
    show(<EmailButton target={TARGET} getHtml={() => ''} />)
    const button = screen.getByTestId('email-document') as HTMLButtonElement
    await waitFor(() => expect(button.textContent).toContain('Email is not set up yet.'))
    expect(button.disabled).toBe(true)
  })

  it('shows the history with a readable failure and reloads after an attempt', async () => {
    show(<MailLogList documentType="sales_invoice" documentId="inv-1" />)
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('mail-log')).toBeNull()
    replies['mail:listLog'] = { ok: true, log: [ROW] }
    act(() => {
      window.dispatchEvent(new Event('erp:mail-logged'))
    })
    const row = await screen.findByTestId('mail-log-row')
    expect(row.textContent).toContain('Failed')
    expect(row.textContent).toContain('The mail server did not accept the email: 550 mailbox full')
    expect(row.textContent).toContain('rina')
  })
})
