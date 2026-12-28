/**
 * Parity harness — one scenario, two backends.
 *
 * `tsBackend` drives today's TypeScript main process in-process (the real
 * `registerIpcHandlers()` behind a mocked `ipcMain`, real `:memory:` DB).
 * `rustBackend` drives the Rust port through the `erp-bridge` binary
 * (newline-delimited JSON on stdin/stdout). Every parity test runs the
 * same assertions against both, so the TypeScript app is the oracle and
 * the Rust port has to give the same answers.
 *
 * Bridge protocol (one JSON object per line):
 *   request  { id, op, ...fields }
 *   response { id, ok: true, result } | { id, ok: false, error }
 * ops: init, invoke, sql, exec, setNow, seedUser, resetSessions,
 *      shutdown. See docs/migrations/tauri-port.md.
 * Plan tauri-port-backup adds the optional `init.dataDir` field and the ops
 * setDialog, setSealing, restartRequests, runScheduledBackup and
 * catchUpDue, reached through `bridgeRequest`.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { vi } from 'vitest'
import { handlers } from './electron-mock'

export type Envelope = Record<string, unknown>

export interface Sender {
  /** Window identity. Electron: webContents id. Tauri: one id per window. */
  readonly id: number
  /** false = the call comes from a page that is not the app's own. */
  readonly trusted?: boolean
  /** true = the call comes from an iframe inside the app page. */
  readonly subframe?: boolean
}

export interface StartOptions {
  /** Database file. Default `:memory:`. */
  readonly dbPath?: string
  /** Password pepper for this start (rust backend only). Default `PARITY_PEPPER`. */
  readonly pepper?: string
  /**
   * App data folder (rust backend only; the TypeScript side reads it from
   * the electron mock). When set, the bridge runs the start-up restore and
   * pre-migration copy and keeps backups in `<dataDir>/backups`.
   */
  readonly dataDir?: string
}

export interface SeedUser {
  readonly username: string
  readonly password: string
  readonly role: 'admin' | 'user'
}

export interface Backend {
  readonly name: 'ts' | 'rust'
  /** Fresh process state: DB open + migrated + currencies seeded, no sessions. */
  start(options?: StartOptions): Promise<void>
  stop(): Promise<void>
  invoke(channel: string, payload: unknown, sender?: number | Sender): Promise<Envelope>
  /** Read rows straight from the backend's database. */
  sql<T = Record<string, unknown>>(query: string, params?: readonly unknown[]): Promise<T[]>
  /** Run one write statement straight on the backend's database (fixtures). */
  exec(query: string, params?: readonly unknown[]): Promise<void>
  /** Freeze the backend clock at `sec` (unix seconds); null = real clock. */
  setNow(sec: number | null): Promise<void>
  /** Insert a user directly (cheap argon2 cost), bypassing the channels. */
  seedUser(user: SeedUser): Promise<{ id: string }>
  /** Drop every window→session binding, as a renderer reload does. */
  resetSessions(): Promise<void>
}

export const MIGRATIONS_DIR = resolve('./drizzle')
export const APP_URL = 'app://erp/index.html'
export const FAST_ARGON = { memoryCost: 1024, timeCost: 2, parallelism: 1 } as const
export const PARITY_PEPPER = 'parity-test-pepper'
/** The TypeScript backend's app data folder (`app.getPath('userData')` in electron-mock). */
export const TS_USER_DATA = join(tmpdir(), 'erp-parity-ts')

function toSender(sender: number | Sender | undefined): Required<Sender> {
  const s = typeof sender === 'number' ? { id: sender } : (sender ?? { id: 1 })
  return { id: s.id, trusted: s.trusted ?? true, subframe: s.subframe ?? false }
}

// ── TypeScript backend ────────────────────────────────────────────────────

async function tsModules() {
  const ipc = await import('../../src/main/ipc/index')
  const db = await import('../../src/main/db/connection')
  const seed = await import('../../src/main/db/seed')
  const auth = await import('../../src/main/auth/service')
  const registry = await import('../../src/main/auth/session-registry')
  return { ipc, db, seed, auth, registry }
}

export const tsBackend: Backend = {
  name: 'ts',
  async start(options = {}) {
    const m = await tsModules()
    handlers.clear()
    m.db.closeDb()
    m.db.initDb(options.dbPath ?? ':memory:')
    m.db.applyMigrations(m.db.getDb(), MIGRATIONS_DIR)
    m.seed.seedCurrencies(m.db.getDb())
    m.registry._resetSessionRegistryForTests()
    m.ipc.registerIpcHandlers({ isTrustedSenderUrl: (url) => url === APP_URL })
  },
  async stop() {
    vi.useRealTimers()
    const m = await tsModules()
    m.registry._resetSessionRegistryForTests()
    m.db.closeDb()
  },
  async invoke(channel, payload, sender) {
    const s = toSender(sender)
    const fn = handlers.get(channel)
    if (!fn) throw new Error(`ts backend: no handler for ${channel}`)
    const event = {
      sender: { id: s.id, once: () => {} },
      senderFrame: {
        url: s.trusted ? APP_URL : 'https://evil.example/',
        parent: s.subframe ? { url: APP_URL } : null,
      },
    }
    return (await fn(event, payload)) as Envelope
  },
  async sql<T>(query: string, params: readonly unknown[] = []) {
    const m = await tsModules()
    return m.db
      .getDb()
      .prepare(query)
      .all(...params) as T[]
  },
  async exec(query, params = []) {
    const m = await tsModules()
    m.db
      .getDb()
      .prepare(query)
      .run(...params)
  },
  async setNow(sec) {
    if (sec === null) {
      vi.useRealTimers()
      return
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(sec * 1000)
  },
  async seedUser(user) {
    const m = await tsModules()
    const created = await m.auth.createUser(user, { ...m.auth.ARGON2_PRODUCTION, ...FAST_ARGON })
    return { id: created.id }
  },
  async resetSessions() {
    const m = await tsModules()
    m.registry._resetSessionRegistryForTests()
  },
}

// ── Rust backend ──────────────────────────────────────────────────────────

export function bridgeBinaryPath(): string {
  const fromEnv = process.env.ERP_BRIDGE_BIN
  if (fromEnv) return resolve(fromEnv)
  const exe = process.platform === 'win32' ? 'erp-bridge.exe' : 'erp-bridge'
  return resolve('target', 'debug', exe)
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

class BridgeProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stderr = ''
  private exited = false

  constructor(bin: string) {
    this.child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000)
    })
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      if (line.trim() === '') return
      const msg = JSON.parse(line) as { id: number; ok: boolean; result?: unknown; error?: string }
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.ok) waiter.resolve(msg.result)
      else waiter.reject(new Error(`erp-bridge: ${msg.error ?? 'unknown error'}`))
    })
    const fail = (why: string) => {
      this.exited = true
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`erp-bridge ${why}. stderr: ${this.stderr}`))
      }
      this.pending.clear()
    }
    this.child.on('exit', (code) => fail(`exited with code ${code}`))
    this.child.on('error', (err) => fail(`failed to start (${err.message})`))
  }

  request(op: string, fields: Record<string, unknown> = {}): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error(`erp-bridge is not running: ${this.stderr}`))
    const id = this.nextId++
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject })
      this.child.stdin.write(`${JSON.stringify({ id, op, ...fields })}\n`)
    })
  }

  async close(): Promise<void> {
    if (this.exited) return
    const done = new Promise<void>((r) => this.child.once('exit', () => r()))
    try {
      await this.request('shutdown')
    } catch {
      // The process may exit before it answers; that is fine.
    }
    this.child.stdin.end()
    await done
  }
}

let bridge: BridgeProcess | null = null

function live(): BridgeProcess {
  if (!bridge) throw new Error('rust backend: start() was not called')
  return bridge
}

export const rustBackend: Backend = {
  name: 'rust',
  async start(options = {}) {
    const bin = bridgeBinaryPath()
    if (!existsSync(bin)) {
      throw new Error(
        `erp-bridge binary not found at ${bin}. Build it first: cargo build -p erp-bridge`
      )
    }
    if (bridge) await bridge.close()
    bridge = new BridgeProcess(bin)
    await bridge.request('init', {
      dbPath: options.dbPath ?? ':memory:',
      migrationsDir: MIGRATIONS_DIR,
      pepper: options.pepper ?? PARITY_PEPPER,
      argon: FAST_ARGON,
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    })
  },
  async stop() {
    if (!bridge) return
    await bridge.close()
    bridge = null
  },
  async invoke(channel, payload, sender) {
    return (await live().request('invoke', {
      sender: toSender(sender),
      channel,
      payload: payload === undefined ? null : payload,
    })) as Envelope
  },
  async sql<T>(query: string, params: readonly unknown[] = []) {
    return (await live().request('sql', { query, params })) as T[]
  },
  async exec(query, params = []) {
    await live().request('exec', { query, params })
  },
  async setNow(sec) {
    await live().request('setNow', { now: sec })
  },
  async seedUser(user) {
    return (await live().request('seedUser', { ...user })) as { id: string }
  },
  async resetSessions() {
    await live().request('resetSessions')
  },
}

/** Send one raw bridge op to the running rust backend (plan tauri-port-backup ops). */
export async function bridgeRequest(
  op: string,
  fields: Record<string, unknown> = {}
): Promise<unknown> {
  return live().request(op, fields)
}

export const BACKENDS: readonly Backend[] = [tsBackend, rustBackend]

// ── Shared scenario helpers ───────────────────────────────────────────────

/** A fixed instant (unix seconds) used wherever a scenario freezes the clock. */
export const T0 = 1_800_000_000

export const ROOT: SeedUser = { username: 'root', password: 'root-pass-1', role: 'admin' }
export const STAFF: SeedUser = { username: 'staff', password: 'staff-pass-1', role: 'user' }

export async function login(
  backend: Backend,
  user: Pick<SeedUser, 'username' | 'password'>,
  sender: number
): Promise<{ token: string; userId: string; expiresAt: number }> {
  const res = await backend.invoke(
    'auth:login',
    { username: user.username, password: user.password },
    sender
  )
  if (res.ok !== true) {
    throw new Error(`login as ${user.username} failed: ${JSON.stringify(res)}`)
  }
  return {
    token: res.token as string,
    userId: (res.user as { id: string }).id,
    expiresAt: res.expiresAt as number,
  }
}
