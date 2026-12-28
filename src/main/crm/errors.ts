export type CrmErrorCode = 'CRM_NOT_FOUND' | 'CRM_INVALID_INPUT' | 'CRM_CONFLICT' | 'FORBIDDEN'

/** A CRM refusal; `code` and `message` reach the renderer unchanged. */
export class CrmError extends Error {
  readonly code: CrmErrorCode
  constructor(code: CrmErrorCode, message: string) {
    super(message)
    this.name = 'CrmError'
    this.code = code
  }
}

export const notFound = (what: 'lead' | 'deal' | 'activity', id: string) =>
  new CrmError('CRM_NOT_FOUND', `${what}_not_found: ${id}`)
export const invalid = (message: string) => new CrmError('CRM_INVALID_INPUT', message)
export const conflict = (message: string) => new CrmError('CRM_CONFLICT', message)
