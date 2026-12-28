/**
 * auditDiff — field-by-field comparison of an audit row's before / after
 * snapshots, with values rendered for people (dates, statuses, booleans,
 * line arrays) instead of raw JSON.
 */
import { statusLabel } from '@renderer/components/StatusBadge'
import type { BoundFormatters } from '@renderer/lib/format'
import { humanize } from './entityLabels'

type T = (key: string, vars?: Record<string, string | number>) => string

export interface DiffRow {
  key: string
  before: unknown
  after: unknown
  changed: boolean
}

/** Keys that are noise in a diff (bookkeeping columns). */
const HIDDEN_KEYS = new Set(['updatedAt', 'updated_at', 'passwordHash', 'password_hash'])

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a === null || b === null) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Union of keys (before order first), flagged when the value changed. */
export function diffSnapshots(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): DiffRow[] {
  const keys: string[] = []
  for (const k of Object.keys(before ?? {})) if (!keys.includes(k)) keys.push(k)
  for (const k of Object.keys(after ?? {})) if (!keys.includes(k)) keys.push(k)
  return keys
    .filter((k) => !HIDDEN_KEYS.has(k))
    .map((key) => {
      const b = before ? before[key] : undefined
      const a = after ? after[key] : undefined
      return { key, before: b, after: a, changed: before !== null && after !== null && !same(b, a) }
    })
}

/** Translated field label (known keys) or a humanized key. */
export function fieldLabel(key: string, t: T): string {
  const k = `audit.field.${key}`
  const v = t(k)
  return v === k ? humanize(key) : v
}

const TIMESTAMP_KEY = /(At|AtUtc|_at|_at_utc|Utc)$/

/** Render one snapshot value for display. */
export function formatAuditValue(key: string, value: unknown, t: T, f: BoundFormatters): string {
  if (value === undefined) return ''
  if (value === null || value === '') return '–'
  if (typeof value === 'boolean') return value ? t('audit.value.yes') : t('audit.value.no')
  if (typeof value === 'number' && TIMESTAMP_KEY.test(key) && value > 100_000_000) {
    return f.dateTime(value)
  }
  if (typeof value === 'string' && key === 'status') return statusLabel(value, t)
  if (typeof value === 'string' && /^-?\d+\.\d{4}$/.test(value)) return f.amount(value)
  if (Array.isArray(value)) return t('audit.value.items', { count: value.length })
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** Names of the changed fields (for the row summary). */
export function changedFieldLabels(rows: readonly DiffRow[], t: T): string[] {
  return rows.filter((r) => r.changed).map((r) => fieldLabel(r.key, t))
}
