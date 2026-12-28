/**
 * Parity harness — the `electron` stand-in for the TypeScript backend.
 *
 * Same shape as the mock in tests/ipc-dispatcher-policy.test.ts: a fake
 * `ipcMain.handle` that captures every registered handler into `handlers`
 * so the harness can call a channel in-process, without a window.
 *
 * Each parity test file registers it with:
 *   vi.mock('electron', async () => (await import('./electron-mock')).electronMock)
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type CapturedHandler = (event: unknown, payload: unknown) => unknown

export const handlers = new Map<string, CapturedHandler>()

const userData = join(tmpdir(), 'erp-parity-ts')

export const electronMock = {
  app: {
    getPath: () => userData,
    getAppPath: () => process.cwd(),
    isPackaged: false,
    quit: () => {},
    on: () => {},
    whenReady: () => Promise.resolve(),
    getPreferredSystemLanguages: () => ['en-US'],
    getSystemLocale: () => 'en-US',
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { openPath: async () => '', openExternal: async () => {} },
  ipcMain: {
    handle: (channel: string, fn: CapturedHandler) => {
      handlers.set(channel, fn)
    },
    listeners: () => [],
  },
  BrowserWindow: class {},
  session: { defaultSession: { webRequest: { onHeadersReceived: () => {} } } },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => '',
  },
}
