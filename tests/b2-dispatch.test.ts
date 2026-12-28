/**
 * B2 — end-to-end through `registerIpcHandlers`: every B2 channel is
 * registered and routed (not the "not implemented" fallback), users:* and
 * company:update are admin-only, company:get works for any user, and
 * the inventory item channels carry sellPrice / minQty.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>()

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/erp-b2-dispatch-test'),
    isPackaged: false,
    quit: vi.fn(),
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  shell: { openPath: vi.fn(async () => '') },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn)
    }),
    listeners: vi.fn(() => []),
  },
  BrowserWindow: vi.fn(),
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}))

const { registerIpcHandlers } = await import('../src/main/ipc/index')
const { applyMigrations, closeDb, getDb, initDb } = await import('../src/main/db/connection')
const { ARGON2_PRODUCTION, createUser } = await import('../src/main/auth/service')
const { _resetSessionRegistryForTests } = await import('../src/main/auth/session-registry')
const { seedChartOfAccounts } = await import('../src/main/accounting/service')
const { seedCurrencies } = await import('../src/main/db/seed')
const { flushSync } = await import('../src/main/audit/writer')

const FAST = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }
const APP_URL = 'app://erp/index.html'

function makeEvent(id: number) {
  return { sender: { id, once: () => {} }, senderFrame: { url: APP_URL, parent: null } }
}

async function call(channel: string, payload: unknown, id: number) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return (await fn(makeEvent(id), payload)) as Record<string, unknown>
}

beforeEach(async () => {
  handlers.clear()
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  _resetSessionRegistryForTests()
  registerIpcHandlers({
    isTrustedSenderUrl: (u) => u === APP_URL,
  })
  await createUser({ username: 'root', password: 'root-pass-1', role: 'admin' }, FAST)
  await createUser({ username: 'staff', password: 'staff-pass-1', role: 'user' }, FAST)
  expect((await call('auth:login', { username: 'root', password: 'root-pass-1' }, 1)).ok).toBe(true)
  expect((await call('auth:login', { username: 'staff', password: 'staff-pass-1' }, 2)).ok).toBe(
    true
  )
})

afterEach(() => {
  flushSync()
  closeDb()
})

const ADMIN = 1
const STAFF = 2
const RANGE = { from: 0, to: 2_000_000_000 }

describe('B2 channels via the dispatcher', () => {
  it('routes every B2 read channel (no IPC_HANDLER_NOT_IMPLEMENTED)', async () => {
    const reads: Array<[string, unknown]> = [
      ['reports:profitLoss', RANGE],
      ['reports:balanceSheet', { asOf: RANGE.to }],
      ['reports:cashFlow', RANGE],
      ['reports:salesByCustomer', RANGE],
      ['reports:salesByItem', RANGE],
      ['reports:salesByPeriod', { ...RANGE, from: RANGE.to - 86_400 * 60, granularity: 'month' }],
      ['reports:purchasesBySupplier', RANGE],
      ['reports:ppnSummary', { from: RANGE.to - 86_400 * 60, to: RANGE.to }],
      ['reports:dashboardSummary', { from: RANGE.to - 86_400 * 7, to: RANGE.to }],
      ['inventory:listWarehouses', {}],
      ['inventory:listAdjustments', {}],
      ['inventory:listTransfers', {}],
      ['company:get', {}],
      ['attachments:list', { entity: 'sales_invoice', entityId: 'x' }],
      ['notifications:list', {}],
    ]
    for (const [channel, payload] of reads) {
      const res = await call(channel, payload, STAFF)
      expect(res.ok, `${channel}: ${JSON.stringify(res).slice(0, 200)}`).toBe(true)
    }
    expect(await call('attachments:add', { entity: 'item', entityId: 'i' }, STAFF)).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_CANCELLED',
    })
  })

  it('users:* and company:update are admin-only', async () => {
    for (const [channel, payload] of [
      ['users:list', {}],
      ['users:create', { username: 'abc', password: 'Rahasia#2026', role: 'user' }],
      ['users:update', { id: 'x', isActive: false }],
      ['users:resetPassword', { id: 'x', newPassword: 'Rahasia#2026' }],
      ['company:update', { name: 'X', address: '', phone: '', email: '', npwp: '' }],
    ] as const) {
      expect(await call(channel, payload, STAFF), channel).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
      })
    }
    const list = await call('users:list', {}, ADMIN)
    expect(list.ok).toBe(true)
    expect((list.users as unknown[]).length).toBe(2)
    expect(
      await call(
        'company:update',
        { name: 'PT X', address: '', phone: '', email: '', npwp: '' },
        ADMIN
      )
    ).toMatchObject({ ok: true, profile: { name: 'PT X' } })
    expect(await call('company:get', {}, STAFF)).toMatchObject({
      ok: true,
      profile: { name: 'PT X' },
    })
  })

  it('a deactivated user loses the bound session immediately', async () => {
    const users = (await call('users:list', {}, ADMIN)).users as Array<{
      id: string
      username: string
    }>
    const staff = users.find((u) => u.username === 'staff')
    expect(await call('users:update', { id: staff?.id, isActive: false }, ADMIN)).toMatchObject({
      ok: true,
    })
    expect(await call('company:get', {}, STAFF)).toMatchObject({
      ok: false,
      code: 'UNAUTHENTICATED',
    })
    expect(
      await call('auth:login', { username: 'staff', password: 'staff-pass-1' }, 2)
    ).toMatchObject({
      ok: false,
      reason: 'invalid_credentials',
    })
  })

  it('inventory:createItem / updateItem carry sellPrice and minQty', async () => {
    const created = await call(
      'inventory:createItem',
      { name: 'Kopi', sellPrice: '25000', minQty: '10' },
      STAFF
    )
    expect(created).toMatchObject({ ok: true, item: { sellPrice: '25000', minQty: '10' } })
    const id = (created.item as { id: string }).id
    expect(await call('inventory:updateItem', { id, minQty: null }, STAFF)).toMatchObject({
      ok: true,
      item: { minQty: null, sellPrice: '25000' },
    })
    expect(await call('inventory:createItem', { name: 'X', sellPrice: '-1' }, STAFF)).toMatchObject(
      {
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      }
    )
  })
})
