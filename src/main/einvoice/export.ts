/**
 * `einvoice:validate` and `einvoice:export` (plan e-invoicing, D9), plus the
 * prepared document `mail:send` attaches.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EinvoiceFormat } from '../../shared/einvoice'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { companyExportsDir } from '../db/company-context'
import { buildEinvoiceModel, type EinvoiceRequest, safeName } from './build'
import { type EinvoiceIssue, validateEinvoice } from './validate'
import { einvoiceXml } from './xml-ubl'

export interface EinvoiceInvalid {
  ok: false
  code: 'EINVOICE_INVALID'
  message: string
  issues: EinvoiceIssue[]
}

export interface PreparedEinvoice {
  ok: true
  format: EinvoiceFormat
  label: string
  xml: string
  warnings: EinvoiceIssue[]
}

const errorsOf = (issues: EinvoiceIssue[]) => issues.filter((i) => i.severity === 'error')

export function checkEinvoice(request: EinvoiceRequest) {
  const model = buildEinvoiceModel(request)
  const issues = validateEinvoice(model)
  return { format: model.format, valid: errorsOf(issues).length === 0, issues }
}

/** The file text, or the refusal listing every issue. */
export function prepareEinvoice(request: EinvoiceRequest): PreparedEinvoice | EinvoiceInvalid {
  const model = buildEinvoiceModel(request)
  const issues = validateEinvoice(model)
  const errors = errorsOf(issues).length
  if (errors > 0) {
    return { ok: false, code: 'EINVOICE_INVALID', message: `einvoice_invalid: ${errors}`, issues }
  }
  return {
    ok: true,
    format: model.format,
    label: model.label,
    xml: einvoiceXml(model),
    warnings: issues,
  }
}

/** Write `<userData>/exports/einvoice-<format>-<label>.xml` and audit it. */
export function exportEinvoice(request: EinvoiceRequest, userDataPath: string) {
  const prepared = prepareEinvoice(request)
  if (!prepared.ok) return prepared
  const { format, label, xml, warnings } = prepared
  const dir = companyExportsDir(userDataPath)
  const file = `einvoice-${format}-${safeName(label)}.xml`
  mkdirSync(dir, { recursive: true })
  const path = join(dir, file)
  writeFileSync(path, xml, 'utf8')
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'einvoice_export',
    entityId: request.documentId,
    action: 'create',
    after: { documentType: request.documentType, documentNumber: label, format, file },
  })
  return { ok: true as const, format, path, warnings }
}
