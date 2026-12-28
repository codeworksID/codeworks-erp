/**
 * `settings:set` allow-list.
 *
 * The renderer may only write the keys listed here. Each entry carries
 * the role required to write it and an optional validator returning an
 * error message (or null when the value is acceptable). Unknown keys are
 * rejected — a compromised renderer can no longer plant arbitrary rows
 * in the `settings` table.
 *
 * Keys in use by the renderer (grep `setSetting(`):
 *   - `display_currency`              state/DisplayCurrency.tsx
 *   - `locale`                        reserved for a server-side locale default
 *   - `sequence.<type>.pattern|next`  legacy renderer numbering (now owned
 *                                     by main via `sequences:update`); admin
 *   - `doc_template_config`           invoice designer (agent E)
 *
 * Sequence configuration (`sequence.config.<type>`) is NOT writable here:
 * it goes through the admin-only `sequences:update` channel.
 */

import { validateDocTemplateConfigJson } from '../../shared/documentTemplateSchema'
import { isUiLocale } from '../../shared/locales'
import { DISABLED_MODULES_SETTING, isSelectableModuleId } from '../../shared/modules'

export type SettingRole = 'admin' | 'authenticated'

export interface SettingRule {
  readonly role: SettingRole
  /** Return an error message to reject the value, or null to accept it. */
  readonly validate?: (value: string) => string | null
}

const MAX_DEFAULT_VALUE_LENGTH = 4096

const LEGACY_SEQUENCE_KEY = /^sequence\.[a-z_]{1,40}\.(pattern|next)$/

/** Per-user "welcome tour seen" flag (onboarding); value '0' | '1'. */
const ONBOARDING_TOUR_SEEN_KEY = /^onboarding\.tour_seen\.[A-Za-z0-9_-]{1,64}$/

const flagRule: SettingRule = {
  role: 'authenticated',
  validate: (value) => (value === '0' || value === '1' ? null : "must be '0' or '1'"),
}

const legacySequenceRule: SettingRule = {
  role: 'admin',
  validate: (value) => (value.length <= 200 ? null : 'value too long'),
}

export const SETTINGS_ALLOWLIST: Readonly<Record<string, SettingRule>> = {
  display_currency: {
    role: 'authenticated',
    validate: (value) => (/^[A-Z]{3}$/.test(value) ? null : 'must be a 3-letter currency code'),
  },
  locale: {
    role: 'authenticated',
    validate: (value) => (isUiLocale(value) ? null : 'unsupported locale'),
  },
  // BCP 47 tag the renderer formats numbers and money with. Any signed-in
  // user may change it; an empty value is not a locale.
  'format.locale': {
    role: 'authenticated',
    validate: (value) =>
      /^[a-z]{2,3}(-[A-Z]{2})?$/.test(value) ? null : 'unsupported format locale',
  },

  // How documents print: 'system' = open the PDF in the OS's PDF app,
  // 'dialog' = Electron's print dialog. Unset → platform default.
  'print.method': {
    role: 'authenticated',
    validate: (value) =>
      value === 'system' || value === 'dialog' ? null : "must be 'system' or 'dialog'",
  },

  // Dashboard "Getting started" checklist hidden ('1') by the user.
  'onboarding.checklist_dismissed': flagRule,

  // Modules the business switched off with the module picker: a JSON
  // array of module ids.
  [DISABLED_MODULES_SETTING]: {
    role: 'admin',
    validate: (value) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch {
        return 'must be a JSON array of module ids'
      }
      if (!Array.isArray(parsed)) return 'must be a JSON array of module ids'
      return parsed.every((v) => typeof v === 'string' && isSelectableModuleId(v))
        ? null
        : 'unknown module id'
    },
  },

  // POS: PPN % added to till sales ('0' for a shop that is not PKP).
  'pos.tax_rate': {
    role: 'admin',
    validate: (value) =>
      /^\d{1,15}(\.\d{1,10})?$/.test(value) && Number(value) <= 100
        ? null
        : 'must be a percentage from 0 to 100',
  },

  // Single-user auto sign-in ('0' = off); read by auth/service getAuthMode.
  'auth.auto_login': {
    role: 'admin',
    validate: (value) => (value === '0' || value === '1' ? null : "must be '0' or '1'"),
  },

  // ── doc_template_config (agent E) ───────────────────────────────────
  // Full zod validation against the shared schema (hex colors, base64
  // png/jpeg/webp data-URL images only, bounded text) plus a 1M-char cap,
  // so a tampered value can never inject into printed HTML/CSS.
  doc_template_config: {
    role: 'admin',
    validate: validateDocTemplateConfigJson,
  },
  // ── end doc_template_config ─────────────────────────────────────────
}

/** Find the rule for a key (exact entries first, then pattern families). */
export function settingRuleFor(key: string): SettingRule | null {
  const exact = Object.hasOwn(SETTINGS_ALLOWLIST, key) ? SETTINGS_ALLOWLIST[key] : undefined
  if (exact) return exact
  if (LEGACY_SEQUENCE_KEY.test(key)) return legacySequenceRule
  if (ONBOARDING_TOUR_SEEN_KEY.test(key)) return flagRule
  return null
}

export type SettingWriteCheck =
  | { ok: true }
  | { ok: false; reason: 'UNKNOWN_KEY' | 'FORBIDDEN' | 'INVALID_VALUE'; message: string }

/**
 * Decide whether `role` may write `value` to `key`. `null` values (an
 * explicit "unset") skip the validator but still need the role.
 */
export function checkSettingWrite(
  key: string,
  value: string | null,
  role: 'admin' | 'user' | null
): SettingWriteCheck {
  const rule = settingRuleFor(key)
  if (!rule) return { ok: false, reason: 'UNKNOWN_KEY', message: `Unknown setting "${key}"` }
  if (role === null || (rule.role === 'admin' && role !== 'admin')) {
    return { ok: false, reason: 'FORBIDDEN', message: `Not allowed to change "${key}"` }
  }
  if (value !== null) {
    if (!rule.validate && value.length > MAX_DEFAULT_VALUE_LENGTH) {
      return { ok: false, reason: 'INVALID_VALUE', message: 'value too long' }
    }
    const err = rule.validate?.(value) ?? null
    if (err !== null) return { ok: false, reason: 'INVALID_VALUE', message: err }
  }
  return { ok: true }
}
