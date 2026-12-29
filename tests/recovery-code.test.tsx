/**
 * Recovery code screens: forgot password on the sign-in page, the code shown
 * once during first-run setup, and the card on the Users page.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { RecoveryCodeCard } from '../src/renderer/pages/settings/RecoveryCodeCard'
import App from '../src/renderer/src/App'
import type { ErpApi } from '../src/shared/erp-api'

const CODE = 'AB12-CD34-EF56-GH78-JK90'
const NEXT = 'ZZ12-CD34-EF56-GH78-JK90'

/** Named methods, and "no" for everything else on the shell. */
function installApi(known: Record<string, unknown>) {
  ;(window as Window & { api?: ErpApi }).api = new Proxy(known, {
    get: (target, key: string) =>
      key in target
        ? target[key]
        : key.startsWith('on')
          ? () => () => {}
          : async () => ({ ok: false }),
  }) as unknown as ErpApi
}

const type = (id: string, text: string) => userEvent.type(screen.getByTestId(id), text)
const click = (id: string) => userEvent.click(screen.getByTestId(id))

describe('recovery code', () => {
  beforeEach(() => window.localStorage.clear())

  it('sets a new password from the sign-in page and shows the next code', async () => {
    const resetWithRecoveryCode = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'invalid_code' })
      .mockResolvedValueOnce({ ok: false, reason: 'weak_password', detail: 'too_simple' })
      .mockResolvedValueOnce({ ok: true, code: NEXT })
    installApi({ resetWithRecoveryCode })
    render(<App />)
    await userEvent.type(await screen.findByTestId('login-username'), 'owner')
    await click('login-forgot-password')
    expect(screen.getByTestId('recovery-username')).toHaveValue('owner')

    await type('recovery-code-input', CODE)
    await type('recovery-password', 'river-stone-42')
    await type('recovery-confirm', 'river')
    await click('recovery-submit')
    expect(screen.getByText('The passwords do not match.')).toBeInTheDocument()
    expect(resetWithRecoveryCode).not.toHaveBeenCalled()

    await type('recovery-confirm', '-stone-42')
    await click('recovery-submit')
    expect(await screen.findByTestId('recovery-error')).toHaveTextContent('do not match')
    await click('recovery-submit')
    expect(await screen.findByText(/too simple/)).toBeInTheDocument()
    await click('recovery-submit')
    expect(resetWithRecoveryCode).toHaveBeenLastCalledWith({
      username: 'owner',
      code: CODE,
      newPassword: 'river-stone-42',
    })

    expect(await screen.findByTestId('recovery-code')).toHaveValue(NEXT)
    expect(screen.getByTestId('recovery-done')).toBeDisabled()
    await click('recovery-saved')
    await click('recovery-done')
    expect(screen.getByTestId('login-username')).toHaveValue('owner')
    expect(screen.getByTestId('login-password')).toHaveValue('')
  })

  it('shows the code during setup, before the business step', async () => {
    let created = false
    const createRecoveryCode = vi.fn(async () => ({ ok: true, code: CODE, createdAt: 1 }))
    installApi({
      createRecoveryCode,
      needsSetup: async () => ({ ok: true, needsSetup: !created }),
      createInitialAdmin: async () => {
        created = true
        return { ok: true, user: { id: 'u1', username: 'owner', role: 'admin' }, token: 'tok' }
      },
    })
    render(<App />)
    await userEvent.click(await screen.findByTestId('setup-start'))
    await type('setup-username', 'owner')
    await type('setup-password', 'river-stone-42')
    await type('setup-confirm', 'river-stone-42')
    await click('setup-submit')

    expect(await screen.findByTestId('recovery-code')).toHaveValue(CODE)
    expect(createRecoveryCode).toHaveBeenCalledWith({ password: 'river-stone-42' })
    expect(screen.getByTestId('setup-progress')).toHaveTextContent('Step 2 of 4')
    expect(screen.queryByTestId('setup-region-step')).toBeNull()
    await click('recovery-saved')
    await click('recovery-done')
    expect(await screen.findByTestId('setup-region-step')).toBeInTheDocument()
  })

  it('warns when there is no code, and makes one with the current password', async () => {
    const createRecoveryCode = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'invalid_password' })
      .mockResolvedValueOnce({ ok: true, code: CODE, createdAt: 1_797_000_000 })
    installApi({
      createRecoveryCode,
      getRecoveryStatus: async () => ({ ok: true, createdAt: null }),
    })
    render(
      <LocaleProvider initialLocale="en">
        <RecoveryCodeCard />
      </LocaleProvider>
    )
    expect(await screen.findByTestId('recovery-status')).toHaveTextContent('no code yet')
    await click('recovery-create')
    await type('recovery-current-password', 'river-stone-42')
    await click('recovery-create-submit')
    expect(await screen.findByText('That is not your current password.')).toBeInTheDocument()
    await click('recovery-create-submit')
    expect(await screen.findByTestId('recovery-code')).toHaveValue(CODE)
    await click('recovery-saved')
    await click('recovery-done')
    await waitFor(() => expect(screen.queryByTestId('recovery-dialog')).toBeNull())
    expect(screen.getByTestId('recovery-status')).toHaveTextContent('Created on')
  })
})
