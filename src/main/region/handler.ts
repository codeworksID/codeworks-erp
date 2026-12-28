/**
 * Handlers for `region:get`, `region:apply`, `currencies:list` and
 * `currencies:setActive`. Merged into the module dispatcher's table; the
 * IPC guard has already checked the session and the role, and the shared
 * contract has validated the payload.
 */
import {
  applyRegion,
  listCurrencies,
  type RegionInput,
  regionInfo,
  setCurrencyActive,
} from './service'

type Wrap = <T>(fn: (d: T) => unknown) => unknown

interface CurrenciesListInput {
  includeInactive?: boolean
}

interface SetCurrencyActiveInput {
  code: string
  isActive: boolean
}

export function regionHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'region:get': wrap(() => ({ ok: true, ...regionInfo() })),
    'region:apply': wrap((d: RegionInput) => ({ ok: true, ...applyRegion(d) })),
    'currencies:list': wrap((d: CurrenciesListInput) => ({
      ok: true,
      currencies: listCurrencies(d.includeInactive === true),
    })),
    'currencies:setActive': wrap((d: SetCurrencyActiveInput) => ({
      ok: true,
      currency: setCurrencyActive(d),
    })),
  }
}
