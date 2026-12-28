/**
 * Parity — update status and install (design D0 + D11, plan global-ready).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port. Neither
 * parity backend configures an updater (TS never calls initUpdater, the
 * bridge host answers ("disabled", None) and Err("not ready")), so the
 * status is always `disabled` and install is never ready.
 *
 * Covered:
 *   - updates:getStatus (authenticated) for staff and admin;
 *   - updates:install (admin) answers UPDATE_NOT_READY;
 *   - no session -> UNAUTHENTICATED on both, staff -> FORBIDDEN on install;
 *   - strict `{}` payloads -> IPC_VALIDATION_FAILED.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const NO_SESSION_WINDOW = 9

describe.each(BACKENDS)('updates ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  it('reports the disabled updater to staff and admin', async () => {
    for (const window of [STAFF_WINDOW, ADMIN_WINDOW]) {
      expect(await backend.invoke('updates:getStatus', {}, window), String(window)).toEqual({
        ok: true,
        state: 'disabled',
        version: null,
      })
    }
  })

  it('answers UPDATE_NOT_READY to an admin install while nothing is downloaded', async () => {
    expect(await backend.invoke('updates:install', {}, ADMIN_WINDOW)).toEqual({
      ok: false,
      code: 'UPDATE_NOT_READY',
      message: 'No update is ready to install',
    })
    // Still disabled afterwards: a refused install changes nothing.
    expect(await backend.invoke('updates:getStatus', {}, ADMIN_WINDOW)).toEqual({
      ok: true,
      state: 'disabled',
      version: null,
    })
  })

  it('refuses a window with no session on both channels and staff on install', async () => {
    for (const channel of ['updates:getStatus', 'updates:install']) {
      const res = await backend.invoke(channel, {}, NO_SESSION_WINDOW)
      expect({ channel, ok: res.ok, code: res.code }).toEqual({
        channel,
        ok: false,
        code: 'UNAUTHENTICATED',
      })
    }
    const staff = await backend.invoke('updates:install', {}, STAFF_WINDOW)
    expect({ ok: staff.ok, code: staff.code }).toEqual({ ok: false, code: 'FORBIDDEN' })
  })

  it('rejects any payload key on both channels', async () => {
    for (const [channel, window] of [
      ['updates:getStatus', STAFF_WINDOW],
      ['updates:getStatus', ADMIN_WINDOW],
      ['updates:install', ADMIN_WINDOW],
    ] as const) {
      for (const payload of [{ force: true }, { version: '1.2.3' }]) {
        const res = await backend.invoke(channel, payload, window)
        expect({ channel, ok: res.ok, code: res.code }).toEqual({
          channel,
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    }
  })
})
