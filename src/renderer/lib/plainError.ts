/**
 * What to tell the user when something failed.
 *
 * The engine answers with codes (`invalid_cost: 0`), validation reports and
 * operating-system errors. Those become a plain sentence in the user's
 * language; a message that is already a sentence is shown as it is. The
 * original text goes to the console for support.
 */
import { activeT } from '@renderer/i18n/active'

const CODE = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*(?::|$)/
const KNOWN_PREFIXES = ['commerce.err.', 'hr.err.', 'crm.err.', 'records.err.'] as const

function family(message: string): string | null {
  if (/IPC payload failed|ZodError|Invalid (input|option|string)/.test(message)) return 'invalid'
  if (/\b(EACCES|EPERM|EBUSY|ENOENT|ENOSPC|EROFS)\b/.test(message)) return 'file'
  if (
    /^(TypeError|ReferenceError|RangeError|SyntaxError|Error invoking)|SQLITE_|constraint failed|Cannot read prop|is not a function/.test(
      message
    )
  )
    return 'unexpected'
  const code = CODE.exec(message)?.[1]
  if (!code) return null
  if (/_not_found$|_deleted$/.test(code)) return 'missing'
  if (/_exists$|_taken$|^duplicate_/.test(code)) return 'taken'
  if (/_required$|_has_no_/.test(code)) return 'incomplete'
  if (/^invalid_|_mismatch$|_invalid_/.test(code)) return 'invalid'
  if (/^cannot_|_not_|_has_|_already_|^not_|_inactive$|^concurrent_/.test(code)) return 'state'
  return 'unexpected'
}

function rawMessage(input: unknown): string {
  if (typeof input === 'string') return input
  if (input && typeof input === 'object' && 'message' in input) {
    return String((input as { message?: unknown }).message ?? '')
  }
  return String(input)
}

export function plainError(input: unknown): string {
  const message = rawMessage(input).replace(
    /^Error invoking remote method '[^']*':\s*(Error:\s*)?/,
    ''
  )
  const t = activeT()
  const kind = family(message)
  if (!t || (kind === null && message !== '')) return message
  if (message) console.warn('[erp]', message)
  const code = CODE.exec(message)?.[1]
  // A short name after the code (a SKU, an account) says which one; ids don't.
  const which = code
    ? /^[\w./-]{1,20}$/.exec(message.slice(message.indexOf(':') + 1).trim())?.[0]
    : null
  const add = (text: string) =>
    which && which !== code && kind !== 'invalid' ? `${text} (${which})` : text
  if (code) {
    for (const prefix of KNOWN_PREFIXES) {
      const text = t(prefix + code)
      // A text that needs a detail belongs to its own screen.
      if (text !== prefix + code && !text.includes('{')) return add(text)
    }
  }
  return add(t(`errors.plain.${kind ?? 'unexpected'}`))
}
