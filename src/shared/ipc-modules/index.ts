/**
 * Channels of the optional modules (bank, assets, POS, projects,
 * payroll), each declared in its own file and merged into `ipcChannels`
 * by `src/shared/ipc.ts`. The renderer reaches them through the typed
 * `window.api.call(channel, request)`; main routes them in
 * `src/main/ipc/modules-dispatch.ts`.
 */
import { assetsChannels } from './assets'
import { bankChannels } from './bank'
import { companiesChannels } from './companies'
import { crmChannels } from './crm'
import { einvoiceChannels } from './einvoice'
import { expensesChannels } from './expenses'
import { filesChannels } from './files'
import { fulfilmentChannels } from './fulfilment'
import { globalChannels } from './global'
import { hrChannels } from './hr'
import { mailChannels } from './mail'
import { manufacturingChannels } from './manufacturing'
import { offsiteChannels } from './offsite'
import { payrollChannels } from './payroll'
import { posChannels } from './pos'
import { pricingChannels } from './pricing'
import { projectsChannels } from './projects'
import { stockChannels } from './stock'

export const moduleChannels = {
  ...bankChannels,
  ...assetsChannels,
  ...posChannels,
  ...projectsChannels,
  ...payrollChannels,
  ...offsiteChannels,
  ...filesChannels,
  ...fulfilmentChannels,
  ...pricingChannels,
  ...globalChannels,
  ...stockChannels,
  ...manufacturingChannels,
  ...einvoiceChannels,
  ...mailChannels,
  ...crmChannels,
  ...hrChannels,
  ...expensesChannels,
  ...companiesChannels,
} as const

export type ModuleChannelName = keyof typeof moduleChannels
