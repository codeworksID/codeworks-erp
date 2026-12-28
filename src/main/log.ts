/**
 * ERP Desktop — main-process log configuration.
 *
 * Centralises every electron-log knob so the rest of the main code
 * just calls `log.info(...)`. Configured once at startup:
 *
 * - File transport writing to `app.getPath('userData')/logs/main.log`,
 *   rotating at 5 MB (overridable in tests) with up to 7 archived
 *   files (`main.log.1` … `main.log.7`). Old files roll forward on
 *   each rotation; the oldest is deleted.
 * - File level from `LOG_LEVEL` (default `info`).
 * - Console transport at `error` in production / `debug` in dev
 *   (when `NODE_ENV === 'development'`) so a packaged build stays
 *   quiet unless something goes wrong.
 * - PII stripping, ON BY DEFAULT: every log line has secret
 *   assignments (`password=…`, `token=…`, `key=…`, `secret=…`,
 *   `authorization=…`, `cookie=…`, JSON `"password":"…"`), bearer
 *   tokens / JWTs, and personal data (emails, phone numbers, NPWP /
 *   NIK tax ids) replaced BEFORE the message reaches any transport;
 *   sensitive keys inside object payloads (secrets + email / phone /
 *   address / taxId / npwp / nik) are masked. The ONLY opt-out is
 *   `LOG_PII_STRIP=false` in a development build (NODE_ENV=development);
 *   production builds always strip.
 *
 * The factory accepts an optional override so unit tests can drive
 * rotation without flushing 5 MB into a real file.
 */
import { existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import log from 'electron-log/main'

/** Default 5 MB rotation threshold; tests override to smaller values. */
export const DEFAULT_MAX_SIZE_BYTES = 5 * 1024 * 1024

/** Default archive count: main.log + 7 rotated files = 8 total. */
export const DEFAULT_ARCHIVE_COUNT = 7

/** Levels electron-log understands (its `LevelOption` union). */
const LOG_LEVELS = new Set(['error', 'warn', 'info', 'verbose', 'debug', 'silly'])

/**
 * Narrow a raw `LOG_LEVEL` env value to an electron-log level, falling
 * back to `info` when the value is absent or not a level electron-log
 * understands. An invalid value must never throw at boot — it just
 * means "use the default".
 */
function resolveLogLevel(
  raw: string | undefined
): 'error' | 'warn' | 'info' | 'verbose' | 'debug' | 'silly' {
  return raw !== undefined && LOG_LEVELS.has(raw)
    ? (raw as 'error' | 'warn' | 'info' | 'verbose' | 'debug' | 'silly')
    : 'info'
}

/**
 * Matches `name=value` assignments for secret-bearing names
 * (password / token / key / secret / authorization / cookie / session).
 *
 * The value is everything up to the next whitespace — or a quoted
 * span, or a `Bearer `-prefixed continuation — greedy enough that a
 * value can never leak, even when it embeds extra `=` signs or
 * query-string separators (`password=secret123&token=abc` is fully
 * swallowed and becomes `password=***`). The leading `[^A-Za-z0-9]`
 * (or start-of-string) guard avoids false positives inside ordinary
 * words (`monkey=…` is untouched) while still catching snake_case
 * spellings (`api_key=…`, `access_token=…`), because `_` is not an
 * ASCII alphanumeric.
 */
const PII_ASSIGNMENT_PATTERN =
  /(^|[^A-Za-z0-9])(password|passwd|pwd|token|key|secret|authorization|cookie|session|email|phone|npwp|nik|address)=("(?:[^"\\]|\\.)*"|'[^']*'|Bearer\s+[^\s]+|[^\s]+)/gi

/** JSON-style `"password": "…"` pairs (serialised payloads in messages). */
const PII_JSON_PAIR_PATTERN =
  /("(?:[A-Za-z_]*(?:password|passwd|token|secret|authorization|cookie|apiKey|api_key|privateKey|licenseKey|email|phone|address|npwp|taxId|tax_id|nik))")(\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\s]+)/gi

/** Bare bearer tokens and JWTs anywhere in a line. */
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g

/** Personal data patterns (Indonesian context). */
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
/** NPWP formatted `99.999.999.9-999.999`, or 15/16 contiguous digits (NPWP / NIK). */
const TAX_ID_PATTERN =
  /\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}(?:\.\d{3})?\b|(?<![\d.])\d{15,16}(?![\d.])/g
/** Phones: +62 / 62 / 08 mobile numbers and other `+<intl>` numbers (spaces/dashes allowed). */
const PHONE_PATTERN =
  /(?<![\w+])(?:\+?62|0)8\d{1,2}[\s-]?\d{3,4}[\s-]?\d{3,5}\b|(?<![\w+])\+\d{1,3}[\s-]?\d{2,4}[\s-]?\d{3,4}[\s-]?\d{3,5}\b/g

/**
 * Matches object keys whose VALUE should be masked entirely. Substring
 * match for the unambiguous secret names (a `refreshToken` /
 * `clientSecret` payload key is still caught); `key` requires a
 * non-letter boundary so innocent keys like `monkeyId` or `keyboard`
 * are left alone but `key`, `api_key`, `licenseKey` and other camelCase
 * spellings are masked. Personal-data keys (email, phone, address,
 * npwp / taxId / nik) are masked too.
 */
const PII_OBJECT_KEY_PATTERN =
  /password|passwd|token|secret|authorization|cookie|(^|[^a-z])key($|[^a-z])|api[_-]?key|access[_-]?key|license[_-]?key|secret[_-]?key|private[_-]?key|public[_-]?key|email|phone|mobile|address|alamat|npwp|tax[_-]?id|^nik$/i

/**
 * Redact secrets (`name=value` assignments, JSON pairs, bearer tokens,
 * JWTs) in a single text chunk. Exported so unit tests can exercise the
 * pure regexes without a transport round-trip.
 */
export function redactSecretsText(text: string): string {
  return text
    .replace(PII_ASSIGNMENT_PATTERN, '$1$2=***')
    .replace(PII_JSON_PAIR_PATTERN, '$1$2"***"')
    .replace(BEARER_PATTERN, 'Bearer ***')
    .replace(JWT_PATTERN, '***')
}

/** Redact personal data (emails, NPWP/NIK, phone numbers) in free text. */
export function redactPersonalDataText(text: string): string {
  return text
    .replace(EMAIL_PATTERN, '[email]')
    .replace(TAX_ID_PATTERN, '[tax-id]')
    .replace(PHONE_PATTERN, '[phone]')
}

/**
 * Full log-line scrub: secrets first (so `token=abc@x.io` reads
 * `token=***`), then personal data.
 */
export function redactPiiText(text: string): string {
  return redactPersonalDataText(redactSecretsText(text))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Recursively scrub PII from one log argument.
 *
 * - Strings: `name=value` assignments are redacted in place.
 * - Objects: any key matching {@link PII_OBJECT_KEY_PATTERN} has its
 *   whole subtree replaced with `'***'`; every other value is
 *   recursed into. A fresh object is only allocated when something
 *   actually changed, so the caller's original argument is never
 *   mutated.
 * - Errors: copied into a plain `{ name, message, stack }` shape with
 *   the message and stack redacted (electron-log otherwise serialises
 *   an Error straight to its stack text).
 */
function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactPiiText(value)
  }

  if (Array.isArray(value)) {
    let changed = false
    const scrubbed = value.map((item) => {
      const next = redactValue(item)
      if (next !== item) {
        changed = true
      }
      return next
    })
    return changed ? scrubbed : value
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactPiiText(value.message),
      stack: value.stack === undefined ? undefined : redactPiiText(value.stack),
    }
  }

  if (!isPlainRecord(value)) {
    return value
  }

  let changed = false
  const scrubbed: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (PII_OBJECT_KEY_PATTERN.test(key)) {
      scrubbed[key] = '***'
      changed = true
    } else {
      const next = redactValue(entry)
      if (next !== entry) {
        changed = true
      }
      scrubbed[key] = next
    }
  }
  return changed ? scrubbed : value
}

/**
 * Redact PII from every argument of a log call. Returns a fresh array
 * when any argument changed and the original array otherwise, so the
 * electron-log hook can cheaply detect "nothing to do" and pass the
 * message through untouched.
 */
export function redactPiiData(data: readonly unknown[]): readonly unknown[] {
  let changed = false
  const scrubbed = data.map((item) => {
    const next = redactValue(item)
    if (next !== item) {
      changed = true
    }
    return next
  })
  return changed ? scrubbed : data
}

/**
 * Roll existing archives forward by one slot when the current log
 * file exceeds `maxSize`. Electron-log calls this once per rotation;
 * we synchronously drop the oldest archive, roll `.N-1 → .N`, …, then
 * rename the live `main.log` to `main.log.1`. Electron-log itself
 * truncates the live file after this callback returns.
 *
 * Sync I/O is required: electron-log's `archiveLogFn` contract says
 * the callback should remove the old file synchronously, otherwise
 * the next write can race against the rename.
 *
 * Exported so unit tests can exercise the rolling logic against a
 * mocked electron-log transport without depending on electron-log's
 * internal threshold detection (which is timing-sensitive).
 */
export function createRollingArchiveFn(maxArchives: number) {
  return (oldLogFile: { path: string }) => {
    const base = oldLogFile.path

    // Drop the oldest slot first so the rename below has a free slot.
    const oldestPath = `${base}.${maxArchives}`
    if (existsSync(oldestPath)) {
      unlinkSync(oldestPath)
    }

    for (let i = maxArchives - 1; i >= 1; i -= 1) {
      const from = `${base}.${i}`
      const to = `${base}.${i + 1}`
      if (existsSync(from)) {
        renameSync(from, to)
      }
    }

    if (existsSync(base)) {
      renameSync(base, `${base}.1`)
    }
  }
}

export interface ConfigureLogOptions {
  /** Override userData root. Defaults to `app.getPath('userData')`. */
  readonly userDataDir: string
  /** Override rotation size in bytes (default 5 MB). */
  readonly maxSizeBytes?: number
  /** Override number of rotated archives to keep (default 7). */
  readonly archiveCount?: number
  /** Force production console level (default: derived from NODE_ENV). */
  readonly isProduction?: boolean
}

/** Signature of the electron-log hook function we install. */
type LogHook = (typeof log.hooks)[number]

let installedStripHook: LogHook | undefined

/**
 * Install (or, when `enabled` is false, remove) the PII-stripping
 * hook on the shared logger. Re-configuration replaces the previous
 * hook instead of stacking duplicates — idempotent like
 * {@link configureMainLog}.
 */
function installPiiStripHook(enabled: boolean): void {
  // Defensive: a stubbed/partial logger may not carry a hooks array.
  if (!Array.isArray(log.hooks)) {
    log.hooks = []
  }
  if (installedStripHook !== undefined) {
    log.hooks = log.hooks.filter((hook) => hook !== installedStripHook)
    installedStripHook = undefined
  }

  if (!enabled) {
    return
  }

  installedStripHook = (message) => {
    const scrubbed = redactPiiData(message.data)
    if (scrubbed === message.data) {
      return message
    }
    return { ...message, data: [...scrubbed] }
  }
  log.hooks.push(installedStripHook)
}

/**
 * Whether the PII-strip hook is active: always in production; in
 * development unless `LOG_PII_STRIP=false`.
 */
export function isPiiStripEnabled(
  isProduction: boolean,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (isProduction) return true
  return env.LOG_PII_STRIP !== 'false'
}

/**
 * Apply the project's log configuration. Idempotent — calling twice
 * applies the same configuration without doubling the transport
 * (electron-log reuses the transport by name).
 *
 * Environment knobs:
 * - `LOG_LEVEL` — file transport level (default `info`).
 * - `NODE_ENV === 'development'` — console transport runs at `debug`;
 *   any other value (or absent) runs at `error`.
 * - `LOG_PII_STRIP=false` — DEV ONLY opt-out of the (default-on)
 *   secret + personal-data redaction. Ignored in production.
 *
 * Returns the resolved main-log path so callers (and tests) can assert
 * the file landed where they expected.
 */
export function configureMainLog(options: ConfigureLogOptions): string {
  const { userDataDir, isProduction = process.env.NODE_ENV !== 'development' } = options
  const maxSize = options.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES
  const archiveCount = options.archiveCount ?? DEFAULT_ARCHIVE_COUNT

  const logsDir = join(userDataDir, 'logs')
  const logFilePath = join(logsDir, 'main.log')

  // Make sure the directory exists before the first write — failing
  // silently here would leave the user with no log file at all.
  mkdirSync(logsDir, { recursive: true })

  log.transports.file.resolvePathFn = () => logFilePath
  log.transports.file.level = resolveLogLevel(process.env.LOG_LEVEL)
  log.transports.file.maxSize = maxSize
  log.transports.file.archiveLogFn = createRollingArchiveFn(archiveCount)

  log.transports.console.level = isProduction ? 'error' : 'debug'
  log.transports.console.format = '[{level}] {text}'

  // PII strip is ON by default; only a development build may opt out
  // with LOG_PII_STRIP=false.
  const piiStrip = isPiiStripEnabled(isProduction)
  installPiiStripHook(piiStrip)

  // Stash the resolved path on the logger so tests can read it back.
  ;(log as unknown as { __erpResolvedPath?: string }).__erpResolvedPath = logFilePath
  ;(log as unknown as { __erpLogsDir?: string }).__erpLogsDir = dirname(logFilePath)

  log.info('main log configured', {
    path: logFilePath,
    maxSizeBytes: maxSize,
    archiveCount,
    isProduction,
    piiStrip,
  })

  return logFilePath
}

/**
 * Resolve the currently-configured main log path. Useful for tests
 * that need to read the file directly to assert rotation behavior.
 */
export function getResolvedLogPath(): string | undefined {
  return (log as unknown as { __erpResolvedPath?: string }).__erpResolvedPath
}

/**
 * Resolve the currently-configured logs directory. Test helper for
 * cleaning up between cases without poking at electron internals.
 */
export function getLogsDir(): string | undefined {
  return (log as unknown as { __erpLogsDir?: string }).__erpLogsDir
}

export { log }
