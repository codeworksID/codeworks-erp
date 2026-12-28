/**
 * Handlers for `taxes:presets`, `taxes:list`, `taxes:save` and
 * `taxes:setDefaults` (plan global-ready, design D4 / D5). Merged into
 * the module dispatcher's table; the IPC guard has already checked the
 * session and the role, and the shared contract has validated the
 * payload.
 */
import {
  listTaxes,
  listTaxPresets,
  saveTaxCode,
  setTaxDefaults,
  type TaxCodeSaveInput,
  type TaxDefaultsInput,
} from './service'

type Wrap = <T>(fn: (d: T) => unknown) => unknown

interface TaxesListInput {
  includeInactive?: boolean
}

export function taxesHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'taxes:presets': wrap(() => ({ ok: true, presets: listTaxPresets() })),
    'taxes:list': wrap((d: TaxesListInput) => ({
      ok: true,
      ...listTaxes(d.includeInactive === true),
    })),
    'taxes:save': wrap((d: TaxCodeSaveInput) => ({
      ok: true,
      taxCode: saveTaxCode(d),
    })),
    'taxes:setDefaults': wrap((d: TaxDefaultsInput) => ({
      ok: true,
      ...setTaxDefaults(d),
    })),
  }
}
