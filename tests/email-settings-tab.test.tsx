/** Settings › Email (plan e-invoicing, TODO 10): the password is write-only. */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { EmailSettingsTab } from '../src/renderer/pages/settings/EmailSettingsTab'
import type { ErpApi } from '../src/shared/erp-api'

const SETTINGS = {
  enabled: true,
  host: 'smtp.kita.example',
  port: 587,
  security: 'starttls',
  username: 'mailer',
  passwordStored: true,
  fromAddress: 'billing@kita.example',
  fromName: null,
  replyTo: null,
  updatedAt: 1,
}
const { passwordStored: _p, updatedAt: _u, ...INPUT } = SETTINGS
const replies: Record<string, unknown> = {}
const call = vi.fn(async (channel: string, _payload: unknown) => replies[channel])
const saves = () => call.mock.calls.filter(([c]) => c === 'mail:setSettings').map(([, p]) => p)
const input = (id: string) => screen.getByTestId(id) as HTMLInputElement

async function mount() {
  ;(window as Window & { api?: ErpApi }).api = { call } as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <EmailSettingsTab />
      </ToastRoot>
    </LocaleProvider>
  )
  await waitFor(() => expect(input('email-host').value).toBe('smtp.kita.example'))
}

describe('EmailSettingsTab', () => {
  beforeEach(() => {
    call.mockClear()
    replies['mail:getSettings'] = { ok: true, settings: SETTINGS }
    replies['mail:setSettings'] = { ok: true, settings: SETTINGS }
  })

  it('never shows the stored password and keeps, replaces or removes it on save', async () => {
    await mount()
    expect(input('email-password').value).toBe('')
    expect(input('email-password').placeholder).toBe('Saved password')
    const save = () => userEvent.click(screen.getByTestId('email-save'))

    await save()
    await waitFor(() => expect(saves()).toHaveLength(1))
    expect(saves()[0]).toEqual(INPUT)

    await userEvent.type(input('email-password'), 'new secret')
    await save()
    await waitFor(() => expect(saves()).toHaveLength(2))
    expect(saves()[1]).toEqual({ ...INPUT, password: 'new secret' })
    await waitFor(() => expect(input('email-password').value).toBe(''))

    await userEvent.click(input('email-clear-password'))
    await save()
    await waitFor(() => expect(saves()).toHaveLength(3))
    expect(saves()[2]).toEqual({ ...INPUT, password: '' })
  })

  it('checks the fields before saving', async () => {
    await mount()
    await userEvent.clear(input('email-from'))
    await userEvent.clear(input('email-port'))
    await userEvent.type(input('email-port'), '99999')
    await userEvent.click(screen.getByTestId('email-save'))
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([
      '1 to 65535',
      'Check the email address.',
    ])
    expect(saves()).toEqual([])
  })

  it('sends a test message and shows a readable failure', async () => {
    replies['mail:test'] = {
      ok: false,
      code: 'MAIL_SEND_FAILED',
      message: 'mail_send_failed: 535 auth failed for ***',
    }
    await mount()
    await userEvent.type(input('email-test-to'), 'me@kita.example')
    await userEvent.click(screen.getByTestId('email-test'))
    expect((await screen.findByTestId('email-test-result')).textContent).toBe(
      'The mail server did not accept the email: 535 auth failed for ***'
    )
  })
})
