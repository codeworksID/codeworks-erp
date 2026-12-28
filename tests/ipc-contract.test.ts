/**
 * IPC contract test (Wave 1, todo 3).
 *
 * Asserts that `validateIpcArgs` correctly rejects malformed payloads,
 * accepts well-formed ones, and returns a structured error for an
 * unknown channel name. Domain shapes are asserted against the ERP's
 * OWN tables (users / items) — never the rekapin DBF legacy.
 */
import { describe, expect, it } from 'vitest'
import {
  type IpcChannelName,
  inventoryItemSchema,
  ipcChannels,
  userSchema,
  validateIpcArgs,
  validateIpcResponse,
} from '../src/shared/ipc'

describe('validateIpcArgs — auth:login', () => {
  it('accepts a valid username + password pair', () => {
    const result = validateIpcArgs('auth:login', { username: 'admin', password: 'secret' })
    expect(result.ok).toBe(true)
  })

  it('rejects an empty username', () => {
    const result = validateIpcArgs('auth:login', { username: '', password: 'secret' })
    expect(result.ok).toBe(false)
  })

  it('rejects a missing password', () => {
    const result = validateIpcArgs('auth:login', { username: 'admin' })
    expect(result.ok).toBe(false)
  })
})

describe('validateIpcArgs — inventory:listItems', () => {
  it('accepts an empty request object (limit/offset both optional)', () => {
    const result = validateIpcArgs('inventory:listItems', {})
    expect(result.ok).toBe(true)
  })

  it('accepts a paginated request', () => {
    const result = validateIpcArgs('inventory:listItems', { limit: 50, offset: 100 })
    expect(result.ok).toBe(true)
  })

  it('rejects a negative offset', () => {
    const result = validateIpcArgs('inventory:listItems', { offset: -1 })
    expect(result.ok).toBe(false)
  })
})

describe('validateIpcArgs — app:healthcheck', () => {
  it('rejects an empty requestId', () => {
    const result = validateIpcArgs('app:healthcheck', { requestId: '' })
    expect(result.ok).toBe(false)
  })

  it('accepts a non-empty requestId', () => {
    const result = validateIpcArgs('app:healthcheck', { requestId: 'boot' })
    expect(result.ok).toBe(true)
  })
})

describe('validateIpcArgs — malformed channel', () => {
  it('returns { ok: false } for an unknown channel name (does not throw)', () => {
    const result = validateIpcArgs('not:a:real:channel' as IpcChannelName, { anything: 1 })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('Unknown IPC channel')
    }
  })

  it('every registered channel has matching schema + description', () => {
    for (const name of Object.keys(ipcChannels) as IpcChannelName[]) {
      const def = ipcChannels[name]
      expect(def.channel).toBe(name)
      expect(typeof def.description).toBe('string')
      expect(def.description.length).toBeGreaterThan(0)
      expect(def.requestSchema).toBeDefined()
      expect(def.responseSchema).toBeDefined()
    }
  })
})

describe('domain response shapes — users (todo 9) + items (todo 18)', () => {
  it('userSchema matches the users table projection (id, username, role)', () => {
    const user = { id: 'u-001', username: 'admin', role: 'admin' as const }
    const parsed = userSchema.safeParse(user)
    expect(parsed.success).toBe(true)
  })

  it('userSchema rejects an unknown role (privilege escalation guard)', () => {
    const user = { id: 'u-001', username: 'admin', role: 'superadmin' }
    const parsed = userSchema.safeParse(user)
    expect(parsed.success).toBe(false)
  })

  it('userSchema accepts the planned role enum exactly: admin | user', () => {
    expect(userSchema.safeParse({ id: '1', username: 'a', role: 'admin' }).success).toBe(true)
    expect(userSchema.safeParse({ id: '1', username: 'a', role: 'user' }).success).toBe(true)
  })

  it('inventoryItemSchema matches the items table projection (id, sku, name, uom, defaultCost, isActive)', () => {
    const item = {
      id: 'i-001',
      sku: 'SKU-0001',
      name: 'Sample Item',
      uom: 'pcs',
      defaultCost: '100.00',
      sellPrice: '150.00',
      minQty: null,
      isActive: true,
    }
    const parsed = inventoryItemSchema.safeParse(item)
    expect(parsed.success).toBe(true)
  })

  it('inventoryItemSchema rejects a numeric defaultCost (must be string for decimal precision)', () => {
    const item = {
      id: 'i-001',
      sku: 'SKU-0001',
      name: 'Sample Item',
      uom: 'pcs',
      defaultCost: 100,
      isActive: true,
    }
    const parsed = inventoryItemSchema.safeParse(item)
    expect(parsed.success).toBe(false)
  })

  it('inventoryItemSchema rejects a missing isActive flag', () => {
    const item = {
      id: 'i-001',
      sku: 'SKU-0001',
      name: 'Sample Item',
      uom: 'pcs',
      defaultCost: '100.00',
    }
    const parsed = inventoryItemSchema.safeParse(item)
    expect(parsed.success).toBe(false)
  })
})

describe('validateIpcResponse — auth:login happy path', () => {
  it('accepts a fully-typed users projection + token', () => {
    const response = {
      ok: true as const,
      user: { id: 'u-001', username: 'admin', role: 'admin' as const },
      token: 'tok-abc123',
    }
    const result = validateIpcResponse('auth:login', response)
    expect(result.ok).toBe(true)
  })

  it('rejects a response that carries rekapin DBF legacy fields', () => {
    const bad = {
      ok: true as const,
      user: { fdcuser: 'admin', fdvnmkaryawan: 'Admin User' },
    }
    const result = validateIpcResponse('auth:login', bad)
    expect(result.ok).toBe(false)
  })

  it('rejects a success response missing the token', () => {
    const bad = {
      ok: true as const,
      user: { id: 'u-001', username: 'admin', role: 'admin' as const },
    }
    const result = validateIpcResponse('auth:login', bad)
    expect(result.ok).toBe(false)
  })

  it('auth:validateSession + auth:logout are registered with matching schemas', () => {
    const validate = validateIpcArgs('auth:validateSession', { token: 'tok' })
    expect(validate.ok).toBe(true)
    const logout = validateIpcArgs('auth:logout', { token: 'tok' })
    expect(logout.ok).toBe(true)
    expect(validateIpcArgs('auth:validateSession', { token: '' }).ok).toBe(false)
    expect(validateIpcArgs('auth:logout', {}).ok).toBe(false)
  })
})

describe('validateIpcResponse — inventory:listItems happy path', () => {
  it('accepts a fully-typed items projection', () => {
    const response = {
      ok: true as const,
      items: [
        {
          id: 'i-001',
          sku: 'SKU-0001',
          name: 'Item One',
          uom: 'pcs',
          defaultCost: '99.50',
          sellPrice: '120.00',
          minQty: '5',
          isActive: true,
        },
      ],
    }
    const result = validateIpcResponse('inventory:listItems', response)
    expect(result.ok).toBe(true)
  })

  it('rejects a response that carries rekapin DBF legacy fields', () => {
    const bad = {
      ok: true as const,
      items: [{ kdBarang: 'X', nama: 'Y', qty: '0', unitName: 'pcs' }],
    }
    const result = validateIpcResponse('inventory:listItems', bad)
    expect(result.ok).toBe(false)
  })
})
