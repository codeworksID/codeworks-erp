/**
 * PII-strip + rotation gate for the main log (Wave 5, todo 35).
 *
 * The plan requires:
 * - `LOG_PII_STRIP=true` redacts `password=…`, `token=…`, `key=…`,
 *   `secret=…` and `authorization=…` values to `***` before the log
 *   line is written (default OFF — dev keeps full logs).
 * - Rotation stays at 5 MB × 7 archives under `userData/logs/` and a
 *   write beyond the threshold must produce an archive while keeping
 *   every file ≤ maxSize.
 *
 * electron-log/main is NOT mocked here — only `electron` is stubbed
 * (it loads a native binary under jsdom). The tests drive the REAL
 * file transport through `resolvePathFn` pointed at a temp dir, the
 * same way the packaged app writes under `app.getPath('userData')`.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock electron BEFORE importing electron-log/main or src/main/log —
// electron-log does `require('electron')` at module top-level and the
// real electron module crashes under jsdom.
vi.mock('electron', () => {
  const appListeners: Record<string, Array<() => void>> = {}
  return {
    app: {
      name: 'erp-log-test-app',
      getPath: vi.fn((name: string) => `/tmp/erp-log-test-userdata/${name}`),
      on: vi.fn((event: string, cb: () => void) => {
        appListeners[event] = appListeners[event] ?? []
        appListeners[event].push(cb)
      }),
      whenReady: vi.fn(() => Promise.resolve()),
      quit: vi.fn(),
    },
    session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
    BrowserWindow: vi.fn(),
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    ipcRenderer: { invoke: vi.fn() },
    contextBridge: { exposeInMainWorld: vi.fn() },
  }
})

import log from 'electron-log/main'

const { configureMainLog, getLogsDir, getResolvedLogPath, redactPiiData, redactPiiText } =
  await import('../src/main/log')

const originalEnv = { ...process.env }

afterEach(() => {
  vi.clearAllMocks()
  process.env.LOG_PII_STRIP = originalEnv.LOG_PII_STRIP
  process.env.LOG_LEVEL = originalEnv.LOG_LEVEL
  process.env.NODE_ENV = originalEnv.NODE_ENV
})

describe('redactPiiText — name=value redaction', () => {
  it('replaces password=secret123 with password=***', () => {
    expect(redactPiiText('login password=secret123 ok')).toBe('login password=*** ok')
  })

  it('redacts token / key / secret / authorization variants', () => {
    expect(redactPiiText('token=abc123')).toBe('token=***')
    expect(redactPiiText('key=xyz')).toBe('key=***')
    expect(redactPiiText('secret=hunter2')).toBe('secret=***')
    expect(redactPiiText('authorization=Bearer eyJhbGciOiJIUzI1NiJ9')).toBe('authorization=***')
  })

  it('redacts case-insensitively and catches snake_case spellings', () => {
    expect(redactPiiText('Password=S3cret')).toBe('Password=***')
    expect(redactPiiText('api_key=abc')).toBe('api_key=***')
    expect(redactPiiText('access_token=xyz')).toBe('access_token=***')
  })

  it('swallows values that embed extra = signs or query separators', () => {
    expect(redactPiiText('password=secret123&token=abc')).toBe('password=***')
  })

  it('does NOT touch innocent words containing "key"', () => {
    expect(redactPiiText('monkey=banana keyboard=usb')).toBe('monkey=banana keyboard=usb')
  })
})

describe('redactPiiText — secrets + personal data (default-on strip)', () => {
  it('redacts JSON-style secret pairs, bare bearer tokens and JWTs', () => {
    expect(redactPiiText('{"password":"hunter2","user":"a"}')).toBe('{"password":"***","user":"a"}')
    expect(redactPiiText('sent Bearer abc.def-123 upstream')).toBe('sent Bearer *** upstream')
    expect(redactPiiText('jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl end')).toBe('jwt *** end')
    expect(redactPiiText('cookie=sid123 session=s-9')).toBe('cookie=*** session=***')
  })

  it('redacts emails, Indonesian phone numbers and NPWP / NIK', () => {
    expect(redactPiiText('customer budi@example.co.id created')).toBe('customer [email] created')
    expect(redactPiiText('call +62 812-3456-7890 or 081234567890')).toBe('call [phone] or [phone]')
    expect(redactPiiText('npwp 01.234.567.8-901.000 ok')).toBe('npwp [tax-id] ok')
    expect(redactPiiText('nik 3171234567890001')).toBe('nik [tax-id]')
  })

  it('leaves ordinary numbers, dates and amounts alone', () => {
    const line = 'invoice INV-2026-0001 total=1500000.00 at 2026-10-12T03:00:00Z ts=1789000000000'
    expect(redactPiiText(line)).toBe(line)
  })

  it('masks personal-data keys in object payloads', () => {
    const scrubbed = redactPiiData([{ name: 'Budi', email: 'b@x.io', phone: '0812', taxId: '1' }])
    expect(scrubbed).toEqual([{ name: 'Budi', email: '***', phone: '***', taxId: '***' }])
  })
})

describe('redactPiiData — whole-message scrubbing', () => {
  it('redacts values nested inside object payloads', () => {
    const data = [{ user: 'admin', password: 'secret123', meta: { apiKey: 'k-123' } }]
    const scrubbed = redactPiiData(data)
    expect(scrubbed).toEqual([{ user: 'admin', password: '***', meta: { apiKey: '***' } }])
  })

  it('does not mutate the caller original argument', () => {
    const original = { user: 'admin', password: 'secret123' }
    redactPiiData([original])
    expect(original.password).toBe('secret123')
  })

  it('returns the SAME data array when nothing needs scrubbing', () => {
    const data = [{ user: 'admin', count: 3 }]
    expect(redactPiiData(data)).toBe(data)
  })

  it('redacts password values inside error messages and stacks', () => {
    const error = new Error('auth failed password=secret123')
    const scrubbed = redactPiiData([error])[0] as { message: string; stack: string }
    expect(scrubbed.message).toBe('auth failed password=***')
    expect(scrubbed.stack).not.toContain('secret123')
  })
})

describe('configureMainLog — env gates + transport config', () => {
  let tempDir: string
  let logsDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'erp-log-pii-'))
    logsDir = join(tempDir, 'logs')
    // Every configureMainLog call emits an info line through the real
    // file transport; point it at this temp dir and silence the console.
    log.transports.file.setAppName('erp-log-test-app')
    log.transports.file.resolvePathFn = () => join(logsDir, 'main.log')
    log.transports.console.writeFn = () => {}
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('defaults the file level to info when LOG_LEVEL is unset', () => {
    delete process.env.LOG_LEVEL
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(log.transports.file.level).toBe('info')
  })

  it('honours LOG_LEVEL for the file transport', () => {
    process.env.LOG_LEVEL = 'debug'
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(log.transports.file.level).toBe('debug')
  })

  it('runs the console at error in production (no NODE_ENV)', () => {
    delete process.env.NODE_ENV
    configureMainLog({ userDataDir: tempDir })
    expect(log.transports.console.level).toBe('error')
  })

  it('runs the console at debug when NODE_ENV=development', () => {
    process.env.NODE_ENV = 'development'
    configureMainLog({ userDataDir: tempDir })
    expect(log.transports.console.level).toBe('debug')
  })

  it('defaults the rotation to 5 MB and resolves under userData/logs', () => {
    const resolved = configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(resolved).toBe(join(logsDir, 'main.log'))
    expect(getResolvedLogPath()).toBe(join(logsDir, 'main.log'))
    expect(getLogsDir()).toBe(logsDir)
    expect(log.transports.file.maxSize).toBe(5 * 1024 * 1024)
    expect(log.transports.file.resolvePathFn(log.transports.file as never)).toBe(
      join(logsDir, 'main.log')
    )
  })

  it('installs the strip hook BY DEFAULT (LOG_PII_STRIP unset)', () => {
    delete process.env.LOG_PII_STRIP
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(log.hooks.length).toBe(1)
    configureMainLog({ userDataDir: tempDir, isProduction: false })
    expect(log.hooks.length).toBe(1)
  })

  it('LOG_PII_STRIP=false opts out ONLY in development; production always strips', () => {
    process.env.LOG_PII_STRIP = 'false'
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(log.hooks.length).toBe(1)
    configureMainLog({ userDataDir: tempDir, isProduction: false })
    expect(log.hooks.length).toBe(0)
  })

  it('installs the strip hook when LOG_PII_STRIP=true', () => {
    process.env.LOG_PII_STRIP = 'true'
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(log.hooks.length).toBe(1)
  })

  it('the installed hook redacts password values in the message data', () => {
    process.env.LOG_PII_STRIP = 'true'
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    const hook = log.hooks[0] as (message: { data: unknown[] }) => unknown
    const result = hook({ data: ['login password=secret123'] }) as { data: unknown[] }
    expect(result.data).toEqual(['login password=***'])
  })

  it('is idempotent: re-configuration does not stack duplicate hooks', () => {
    process.env.LOG_PII_STRIP = 'true'
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    configureMainLog({ userDataDir: tempDir, isProduction: true })
    expect(log.hooks.length).toBe(1)

    // The dev opt-out removes the hook entirely.
    process.env.LOG_PII_STRIP = 'false'
    configureMainLog({ userDataDir: tempDir, isProduction: false })
    expect(log.hooks.length).toBe(0)
  })
})

describe('real file transport — PII + rotation end-to-end', () => {
  let tempDir: string
  let logsDir: string
  let logFilePath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'erp-log-real-'))
    logsDir = join(tempDir, 'logs')
    logFilePath = join(logsDir, 'main.log')
    log.transports.file.setAppName('erp-log-test-app')
    log.transports.file.resolvePathFn = () => logFilePath
    log.transports.console.writeFn = () => {}
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('a) strips password=secret123 to password=*** on disk', () => {
    process.env.LOG_PII_STRIP = 'true'
    configureMainLog({ userDataDir: tempDir, isProduction: true })

    log.info('login password=secret123 ok')
    log.info('token=abc123 key=xyz authorization=Bearer eyJhbGciOiJIUzI1NiJ9')

    const content = readFileSync(logFilePath, 'utf-8')
    expect(content).toContain('password=***')
    expect(content).not.toContain('secret123')
    expect(content).not.toContain('token=abc123')
    expect(content).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('b) redacts token/key/secret/authorization variants through the hook', () => {
    process.env.LOG_PII_STRIP = 'true'
    configureMainLog({ userDataDir: tempDir, isProduction: true })

    log.info('raw secret=hunter2 password=p@ss token=tok-1 api_key=k9')

    const content = readFileSync(logFilePath, 'utf-8')
    for (const leaked of ['hunter2', 'p@ss', 'tok-1', 'k9']) {
      expect(content).not.toContain(leaked)
    }
    expect(content).toContain('secret=***')
    expect(content).toContain('password=***')
    expect(content).toContain('token=***')
    expect(content).toContain('api_key=***')
  })

  it('c) passes the raw line through only with the dev opt-out (LOG_PII_STRIP=false in development)', () => {
    process.env.LOG_PII_STRIP = 'false'
    configureMainLog({ userDataDir: tempDir, isProduction: false })

    log.info('login password=secret123 ok')

    const content = readFileSync(logFilePath, 'utf-8')
    expect(content).toContain('password=secret123')
    expect(content).not.toContain('password=***')
  })

  it('d) rotates past maxSize: archives exist, every file ≤ maxSize, exactly 7 kept', () => {
    process.env.LOG_PII_STRIP = 'true'
    configureMainLog({
      userDataDir: tempDir,
      maxSizeBytes: 10 * 1024,
      archiveCount: 7,
      isProduction: true,
    })

    // ~340 bytes per line incl. the timestamp prefix → 500 lines is
    // well past the 10 KB threshold and spans several rotations.
    const filler = 'x'.repeat(300)
    for (let i = 0; i < 500; i += 1) {
      log.info(`chunk ${i} ${filler} password=secret${i}`)
    }

    const files = readdirSync(logsDir)
      .filter((f) => f.startsWith('main.log'))
      .sort()
    // Exactly main.log + .1 … .7 — the oldest archive was dropped.
    expect(files).toHaveLength(8)
    expect(files[1]).toBe('main.log.1')
    expect(files[7]).toBe('main.log.7')

    const sizes = files.map((f) => statSync(join(logsDir, f)).size)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(10 * 1024)

    // Every chunk carried a PII value that must never reach disk, and
    // the redacted marker must actually be present.
    for (const file of files) {
      const content = readFileSync(join(logsDir, file), 'utf-8')
      expect(content).not.toMatch(/password=secret\d+/)
    }
    const allContent = files.map((f) => readFileSync(join(logsDir, f), 'utf-8')).join('')
    expect(allContent).toContain('password=***')
  })

  it('e) lands under the logs directory derived from userData', () => {
    process.env.LOG_PII_STRIP = 'true'
    const resolved = configureMainLog({ userDataDir: tempDir, isProduction: true })

    expect(resolved).toBe(join(tempDir, 'logs', 'main.log'))
    expect(readdirSync(tempDir)).toContain('logs')

    log.info('hello world')
    expect(readdirSync(logsDir)).toContain('main.log')
  })
})
