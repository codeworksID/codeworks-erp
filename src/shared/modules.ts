/**
 * Module catalogue shared by main and the renderer.
 *
 * Every module is on by default. The module picker (Settings → Modules)
 * lets a business hide the ones it does not use; that choice is stored
 * in `modules.disabled`. `dashboard`, `masters` and `settings` always
 * stay, and so do the audit log and the recycle bin.
 */

/** Every module the picker lists. */
export const SELECTABLE_MODULE_IDS = [
  'inventory',
  'sales',
  'purchasing',
  'accounting',
  'reports',
  'bank',
  'assets',
  'pos',
  'projects',
  'construction',
  'payroll',
  'manufacturing',
  'crm',
  'hr',
] as const

export type SelectableModuleId = (typeof SELECTABLE_MODULE_IDS)[number]

/** Settings key holding the JSON array of modules the business switched off. */
export const DISABLED_MODULES_SETTING = 'modules.disabled'

export function isSelectableModuleId(value: string): value is SelectableModuleId {
  return (SELECTABLE_MODULE_IDS as readonly string[]).includes(value)
}

/**
 * Parse the stored `modules.disabled` value. Anything unreadable or
 * unknown is dropped, so a bad value can never hide more than it names.
 */
export function parseDisabledModules(raw: string | null | undefined): SelectableModuleId[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: SelectableModuleId[] = []
  for (const v of parsed) {
    if (typeof v === 'string' && isSelectableModuleId(v) && !out.includes(v)) out.push(v)
  }
  return out
}

/** The modules that show: every selectable module minus the ones switched off. */
export function enabledModules(input: {
  disabled: readonly SelectableModuleId[]
}): Set<SelectableModuleId> {
  const out = new Set<SelectableModuleId>(SELECTABLE_MODULE_IDS)
  for (const id of input.disabled) out.delete(id)
  return out
}

/** The modules by area, in the order every picker lists them. */
export const MODULE_SECTIONS = [
  { key: 'core', ids: ['inventory', 'sales', 'purchasing', 'crm'] },
  { key: 'books', ids: ['accounting', 'reports', 'bank', 'assets'] },
  {
    key: 'industry',
    ids: ['pos', 'projects', 'construction', 'payroll', 'hr', 'manufacturing'],
  },
] as const satisfies ReadonlyArray<{ key: string; ids: readonly SelectableModuleId[] }>

const BOOKS = ['accounting', 'reports', 'bank'] as const

/** What first-run setup ticks for each kind of business. */
export const BUSINESS_TYPES = [
  { key: 'shop', ids: ['inventory', 'sales', 'purchasing', 'pos', ...BOOKS] },
  { key: 'trading', ids: ['inventory', 'sales', 'purchasing', 'crm', ...BOOKS] },
  { key: 'services', ids: ['sales', 'crm', 'projects', ...BOOKS] },
  {
    key: 'construction',
    ids: ['inventory', 'sales', 'purchasing', 'construction', 'assets', ...BOOKS],
  },
  {
    key: 'manufacturing',
    ids: ['inventory', 'sales', 'purchasing', 'manufacturing', 'assets', ...BOOKS],
  },
  { key: 'all', ids: SELECTABLE_MODULE_IDS },
] as const satisfies ReadonlyArray<{ key: string; ids: readonly SelectableModuleId[] }>
