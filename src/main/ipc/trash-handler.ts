/**
 * Trash IPC Handlers
 *
 * Exposes trash:list and trash:restore to the renderer process.
 */

import type {
  TrashListRequest,
  TrashListResponse,
  TrashRestoreRequest,
  TrashRestoreResponse,
} from '../../shared/ipc'
import { listDeletedRecords, restoreDeletedRecord } from '../trash/service'

export function handleTrashList(request: TrashListRequest): TrashListResponse {
  try {
    const items = listDeletedRecords(request)
    return { ok: true, items }
  } catch (err) {
    console.error('[trash:list] error', err)
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function handleTrashRestore(request: TrashRestoreRequest): TrashRestoreResponse {
  try {
    const restored = restoreDeletedRecord(request)
    return { ok: true, restored }
  } catch (err) {
    console.error('[trash:restore] error', err)
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
