/**
 * The type of `window.api`, derived from the method table and the channel
 * schemas, so a method can never disagree with its channel. The Tauri
 * bridge (`src/renderer/src/tauri-api.ts`) builds the object at runtime
 * from the same table.
 */
import type { API_METHODS } from './api-methods'
import type { ChannelTypes, IpcChannelName } from './ipc'
import type { ModuleChannelName } from './ipc-modules'

type MethodRow = (typeof API_METHODS)[number]

type Call<C extends IpcChannelName, Arg extends MethodRow[2]> = Arg extends 'none'
  ? () => Promise<ChannelTypes<C>['response']>
  : Arg extends 'default'
    ? (request?: ChannelTypes<C>['request']) => Promise<ChannelTypes<C>['response']>
    : (request: ChannelTypes<C>['request']) => Promise<ChannelTypes<C>['response']>

export type ErpApi = {
  readonly [Row in MethodRow as Row[0]]: Call<Row[1], Row[2]>
} & {
  /**
   * Optional-module channels (bank, assets, POS, projects, payroll, …):
   * `window.api.call('bank:autoMatch', {...})`. Module channels only.
   */
  readonly call: <K extends ModuleChannelName>(
    channel: K,
    request: ChannelTypes<K>['request']
  ) => Promise<ChannelTypes<K>['response']>
}
