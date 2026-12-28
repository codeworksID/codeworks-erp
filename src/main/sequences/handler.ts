/**
 * Electron-free IPC handlers for the document-number sequences
 * (`sequences:list`, `sequences:update` (admin, enforced by the
 * dispatcher policy), `sequences:peek`).
 */
import type {
  SequencesListResponse,
  SequencesPeekRequest,
  SequencesPeekResponse,
  SequencesUpdateRequest,
  SequencesUpdateResponse,
} from '../../shared/ipc'
import { listSequences, peekSequence, updateSequence } from './service'

export function handleSequencesList(): SequencesListResponse {
  return { ok: true, sequences: listSequences() }
}

export function handleSequencesUpdate(request: SequencesUpdateRequest): SequencesUpdateResponse {
  const reason = updateSequence(request)
  return reason === null ? { ok: true } : { ok: false, reason }
}

export function handleSequencesPeek(request: SequencesPeekRequest): SequencesPeekResponse {
  return { ok: true, code: peekSequence(request.type) }
}
