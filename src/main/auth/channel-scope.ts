/**
 * Which database a channel runs on (plan multi-company, D2).
 *
 *   global   the home file (company 1's file, which also holds people,
 *            sign-ins and the list of companies)
 *   company  the file of the company the caller's session is in
 *
 * Anything not listed is `company`, so a new channel can never read
 * another company's data by accident. `npm run gen:channels` copies the
 * answer into the Rust manifest.
 */
export type ChannelScope = 'global' | 'company'

export const GLOBAL_SCOPE_PREFIXES = [
  'app:',
  'auth:',
  'backup:',
  'companies:',
  'offsite:',
  'restore:',
  'support:',
  'updates:',
  'users:',
] as const

export function scopeFor(channel: string): ChannelScope {
  return GLOBAL_SCOPE_PREFIXES.some((p) => channel.startsWith(p)) ? 'global' : 'company'
}
