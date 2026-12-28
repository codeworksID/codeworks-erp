/**
 * Electron wiring for the B2 channels: builds the `B2Deps` (userData
 * path, native file dialog, shell.openPath) and routes
 * through `routeB2Channel`. Called from `registerIpcHandlers` before its
 * own switch; returns `NOT_B2_CHANNEL` for every other channel.
 *
 * `shell` / `dialog` are only touched when a channel needs them.
 */
import { app, dialog, shell } from 'electron'
import { type B2Deps, NOT_B2_CHANNEL, routeB2Channel } from './b2-handler'

export { NOT_B2_CHANNEL }

function electronDeps(): B2Deps {
  const userDataPath = app.getPath('userData')
  return {
    userDataPath,
    showOpenDialog: (options) => dialog.showOpenDialog(options),
    openPath: (path) => shell.openPath(path),
  }
}

export function dispatchB2(channel: string, data: unknown): unknown | typeof NOT_B2_CHANNEL {
  return routeB2Channel(channel, data, electronDeps)
}
