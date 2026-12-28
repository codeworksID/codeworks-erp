/**
 * Parity — how text length is counted, for the channels ported by plan
 * tauri-port-foundation.
 *
 * Request validation (zod 4) counts Unicode code points, so one emoji is
 * one character. The app's own password rule uses `password.length`
 * (UTF-16 units) for the minimum and counts distinct code points for
 * "too simple". The Rust port of plan 1 counted UTF-16 units in request
 * validation; this file pins the corrected behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW } from './fixtures'
import { BACKENDS, login, ROOT, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const E = '😀'

describe.each(BACKENDS)('text length rules ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
  })

  afterEach(async () => {
    await backend.stop()
  })

  it('counts code points for the first-run password minimum', async () => {
    const res = await backend.invoke(
      'auth:createInitialAdmin',
      { username: 'owner', password: `ab${E}😁😂😃` },
      ADMIN_WINDOW
    )
    expect(res).toMatchObject({ ok: false, code: 'IPC_VALIDATION_FAILED' })
    expect(await backend.sql('SELECT * FROM users')).toEqual([])
  })

  it('accepts a long emoji password by code points, then applies the app rules', async () => {
    const res = await backend.invoke(
      'auth:createInitialAdmin',
      { username: 'owner', password: E.repeat(256) },
      ADMIN_WINDOW
    )
    expect(res).toEqual({ ok: false, reason: 'weak_password', detail: 'too_simple' })
    expect(
      await backend.invoke(
        'auth:createInitialAdmin',
        { username: 'owner', password: E.repeat(257) },
        ADMIN_WINDOW
      )
    ).toMatchObject({ code: 'IPC_VALIDATION_FAILED' })
    const four = await backend.invoke(
      'auth:createInitialAdmin',
      { username: 'owner', password: `${E}😁😂😃${E}😁😂😃` },
      ADMIN_WINDOW
    )
    expect(four.ok).toBe(true)
  })

  it('counts code points for user-management fields', async () => {
    await backend.seedUser(ROOT)
    await login(backend, ROOT, ADMIN_WINDOW)
    const ok = await backend.invoke(
      'users:create',
      { username: 'kasir', displayName: E.repeat(120), password: 'Kasir-pass-1', role: 'user' },
      ADMIN_WINDOW
    )
    expect(ok.ok).toBe(true)
    // The app then cuts the display name to 120 UTF-16 units: 60 emoji.
    expect((ok.user as { displayName: string }).displayName).toBe(E.repeat(60))
    expect(
      await backend.invoke(
        'users:create',
        { username: 'kasir2', displayName: E.repeat(121), password: 'Kasir-pass-1', role: 'user' },
        ADMIN_WINDOW
      )
    ).toMatchObject({ code: 'IPC_VALIDATION_FAILED' })
    // A cut inside an emoji leaves half of it, which SQLite stores as U+FFFD.
    const split = await backend.invoke(
      'users:create',
      {
        username: 'kasir3',
        displayName: `  a${E.repeat(60)} `,
        password: 'Kasir-pass-1',
        role: 'user',
      },
      ADMIN_WINDOW
    )
    expect((split.user as { displayName: string }).displayName).toBe(`a${E.repeat(59)}�`)
    // Display names and usernames are trimmed with JavaScript's rules (U+FEFF yes, U+0085 no).
    const trimmed = await backend.invoke(
      'users:create',
      { username: '﻿kasir4 ', displayName: '\u0085X﻿', password: 'Kasir-pass-1', role: 'user' },
      ADMIN_WINDOW
    )
    expect(trimmed.user).toMatchObject({ username: 'kasir4', displayName: '\u0085X' })
    const id = (ok.user as { id: string }).id
    expect(
      await backend.invoke('users:resetPassword', { id, newPassword: E.repeat(256) }, ADMIN_WINDOW)
    ).toEqual({
      ok: false,
      code: 'USERS_WEAK_PASSWORD',
      message: 'weak_password',
      detail: 'too_simple',
    })
    expect(
      await backend.invoke('users:update', { id, displayName: `${E.repeat(120)}` }, ADMIN_WINDOW)
    ).toMatchObject({ ok: true })
    expect(
      await backend.invoke(
        'users:create',
        { username: `a${E}b`, password: 'Kasir-pass-1', role: 'user' },
        ADMIN_WINDOW
      )
    ).toEqual({ ok: false, code: 'USERS_INVALID_USERNAME', message: `invalid_username: a${E}b` })
  })
})
