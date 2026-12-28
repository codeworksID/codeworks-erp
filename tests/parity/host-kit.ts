/**
 * Parity kit — the shell services the remaining channels need: the native
 * Open and Save dialogs, opening a file with its default app, and an app
 * data folder of the test file's own.
 *
 * TypeScript side: the file's electron mock (`hostElectronMock`) answers
 * `dialog.showOpenDialog` from `hostState`, records `shell.openPath`
 * calls, and `startWithHost` installs a fake through the injection point
 * `setFileSaver` (files-handler).
 *
 * Rust side (plan tauri-port-remaining): two bridge ops.
 *   setHost   { openFile: string|null, savePath: string|null, openPathError: string }
 *             The answers for every following Open / Save dialog (null =
 *             the user cancels) and what opening a file answers ('' = it
 *             opened). Also clears the recorded calls.
 *   hostCalls → { openedPaths: string[],
 *               saveDialogs: { defaultPath: string, filters: { name: string, extensions: string[] }[] }[] }
 *             Every call since the last setHost, in call order. The bridge
 *             has no Downloads folder, so `defaultPath` is the bare file
 *             name, as TypeScript gives with an empty download folder.
 *
 * Each test file mocks electron with its own folder label:
 *   vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('inventory'))
 * and starts each backend with `startWithHost(backend, 'inventory')`.
 */
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMock } from './electron-mock'
import { type Backend, bridgeRequest, type StartOptions } from './harness'

export interface SaveDialogCall {
  readonly defaultPath: string
  readonly filters: { name: string; extensions: string[] }[]
}

export interface HostCalls {
  readonly openedPaths: string[]
  readonly saveDialogs: SaveDialogCall[]
}

export interface HostAnswers {
  /** The file the Open dialog returns; null = cancelled. */
  readonly openFile?: string | null
  /** The path the Save dialog returns; null = cancelled. */
  readonly savePath?: string | null
  /** What opening a file answers: '' = opened, else the error text. */
  readonly openPathError?: string
}

/** TypeScript-side state, one per test file (vitest isolates modules per file). */
export const hostState = {
  userData: join(tmpdir(), 'erp-parity-host-default-ts'),
  openFile: null as string | null,
  savePath: null as string | null,
  openPathError: '',
  openedPaths: [] as string[],
  saveDialogs: [] as SaveDialogCall[],
}

/** The app data folder a backend uses for this file label. */
export function hostDataDir(label: string, backend: Backend): string {
  return join(tmpdir(), `erp-parity-host-${label}-${backend.name}`)
}

/** The electron stand-in for a file: its own userData, controllable dialogs. */
export function hostElectronMock(label: string) {
  hostState.userData = join(tmpdir(), `erp-parity-host-${label}-ts`)
  return {
    ...electronMock,
    app: { ...electronMock.app, getPath: () => hostState.userData },
    dialog: {
      showOpenDialog: async () =>
        hostState.openFile === null
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [hostState.openFile] },
    },
    shell: {
      openPath: async (path: string) => {
        hostState.openedPaths.push(path)
        return hostState.openPathError
      },
    },
  }
}

function clearTsCalls(): void {
  hostState.openedPaths = []
  hostState.saveDialogs = []
}

/**
 * Start `backend` with a fresh, empty app data folder for this label and
 * no dialog answers (every dialog is cancelled). Returns the folder.
 */
export async function startWithHost(
  backend: Backend,
  label: string,
  options: Omit<StartOptions, 'dataDir'> = {}
): Promise<string> {
  const dir = hostDataDir(label, backend)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  if (backend.name === 'rust') {
    await backend.start({ ...options, dataDir: dir })
    await setHost(backend, {})
    return dir
  }
  hostState.userData = dir
  await backend.start(options)
  const files = await import('../../src/main/ipc/files-handler')
  files.setFileSaver(async (dialogOptions) => {
    hostState.saveDialogs.push({
      defaultPath: dialogOptions.defaultPath,
      filters: dialogOptions.filters,
    })
    return hostState.savePath === null
      ? { canceled: true }
      : { canceled: false, filePath: hostState.savePath }
  }, '')
  await setHost(backend, {})
  return dir
}

/** Set the dialog / open-file answers and clear the recorded calls. */
export async function setHost(backend: Backend, answers: HostAnswers): Promise<void> {
  const full = {
    openFile: answers.openFile ?? null,
    savePath: answers.savePath ?? null,
    openPathError: answers.openPathError ?? '',
  }
  if (backend.name === 'rust') {
    await bridgeRequest('setHost', full)
    return
  }
  hostState.openFile = full.openFile
  hostState.savePath = full.savePath
  hostState.openPathError = full.openPathError
  clearTsCalls()
}

/** Every shell call since the last `setHost`, in call order. */
export async function hostCalls(backend: Backend): Promise<HostCalls> {
  if (backend.name === 'rust') {
    return (await bridgeRequest('hostCalls', {})) as HostCalls
  }
  return {
    openedPaths: [...hostState.openedPaths],
    saveDialogs: hostState.saveDialogs.map((call) => ({ ...call })),
  }
}
