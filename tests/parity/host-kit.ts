/**
 * Parity kit — the shell services the remaining channels need: the native
 * Open and Save dialogs, opening a file with its default app, and an app
 * data folder of the test file's own.
 *
 * Two bridge ops:
 *   setHost   { openFile: string|null, savePath: string|null, openPathError: string }
 *             The answers for every following Open / Save dialog (null =
 *             the user cancels) and what opening a file answers ('' = it
 *             opened). Also clears the recorded calls.
 *   hostCalls → { openedPaths: string[], httpGets: string[],
 *               saveDialogs: { defaultPath: string, filters: { name: string, extensions: string[] }[] }[] }
 *             Every call since the last setHost, in call order. The bridge
 *             has no Downloads folder, so `defaultPath` is the bare file
 *             name.
 *
 * Start the backend with `startWithHost(backend, 'inventory')`; the label
 * names the file's own data folder.
 */
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Backend, bridgeRequest, type StartOptions } from './harness'

export interface SaveDialogCall {
  readonly defaultPath: string
  readonly filters: { name: string; extensions: string[] }[]
}

export interface HostCalls {
  readonly openedPaths: string[]
  readonly httpGets: string[]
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

/** The app data folder a backend uses for this file label. */
export function hostDataDir(label: string, backend: Backend): string {
  return join(tmpdir(), `erp-parity-host-${label}-${backend.name}`)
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
  await backend.start({ ...options, dataDir: dir })
  await setHost(backend, {})
  return dir
}

/** Set the dialog / open-file answers and clear the recorded calls. */
export async function setHost(_backend: Backend, answers: HostAnswers): Promise<void> {
  await bridgeRequest('setHost', {
    openFile: answers.openFile ?? null,
    savePath: answers.savePath ?? null,
    openPathError: answers.openPathError ?? '',
  })
}

/** Every shell call since the last `setHost`, in call order. */
export async function hostCalls(_backend: Backend): Promise<HostCalls> {
  return (await bridgeRequest('hostCalls', {})) as HostCalls
}
