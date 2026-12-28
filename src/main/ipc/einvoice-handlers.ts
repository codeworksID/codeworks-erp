/** Handlers for e-invoicing (`einvoice:`): identity, checking and export. */
import type { EinvoiceRequest } from '../einvoice/build'
import {
  type ConfigInput,
  getConfig,
  getPartySettings,
  type PartyInput,
  setConfig,
  setPartySettings,
} from '../einvoice/config'
import { checkEinvoice, exportEinvoice } from '../einvoice/export'
import { defaultUserDataPath } from './reports-handler'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function einvoiceHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'einvoice:getConfig': wrap(() => ({ ok: true, config: getConfig() })),
    'einvoice:setConfig': wrap((d: ConfigInput) => ({ ok: true, config: setConfig(d) })),
    'einvoice:getPartySettings': wrap((d: { customerId: string }) => ({
      ok: true,
      settings: getPartySettings(d.customerId),
    })),
    'einvoice:setPartySettings': wrap((d: PartyInput) => ({
      ok: true,
      settings: setPartySettings(d),
    })),
    'einvoice:validate': wrap((d: EinvoiceRequest) => ({ ok: true, ...checkEinvoice(d) })),
    'einvoice:export': wrap((d: EinvoiceRequest) => exportEinvoice(d, defaultUserDataPath())),
  }
}
