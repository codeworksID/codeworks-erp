/**
 * EinvoiceExportDialog — check a posted invoice or credit note against the
 * e-invoice rules and write its file to the exports folder.
 */

import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import type { EinvoiceFormat } from '@shared/einvoice'
import { CircleCheck, FileCode2, LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { einvoiceRefusal, FormatSelect } from './einvoiceUi'
import { type EinvoiceIssue, IssueList } from './IssueList'

export interface EinvoiceExportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  documentType: 'sales_invoice' | 'sales_credit_note'
  documentId: string
  documentNumber: string
  /** The credit note's stored reason. */
  creditReason?: string | null | undefined
}

export function EinvoiceExportDialog({
  open,
  onOpenChange,
  documentType,
  documentId,
  documentNumber,
  creditReason,
}: EinvoiceExportDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [format, setFormat] = useState<EinvoiceFormat>('peppol-bis-3')
  const [buyerReference, setBuyerReference] = useState('')
  const [reason, setReason] = useState('')
  const [issues, setIssues] = useState<EinvoiceIssue[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [path, setPath] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reset = () => {
    setIssues(null)
    setError(null)
    setPath(null)
  }

  useEffect(() => {
    if (!open) return
    setIssues(null)
    setError(null)
    setPath(null)
    setBuyerReference('')
    setReason(creditReason ?? '')
    void window.api
      .call('einvoice:getConfig', {})
      .then((res) => {
        if (res.ok) setFormat(res.config.defaultFormat)
      })
      .catch(() => undefined)
  }, [open, creditReason])

  const request = {
    documentType,
    documentId,
    format,
    ...(buyerReference.trim() ? { buyerReference: buyerReference.trim() } : {}),
    ...(documentType === 'sales_credit_note' && reason.trim() ? { reason: reason.trim() } : {}),
  }

  const run = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    reset()
    try {
      await action()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  const check = () =>
    run(async () => {
      const res = await window.api.call('einvoice:validate', request)
      if (res.ok) setIssues(res.issues)
      else setError(einvoiceRefusal(t, res))
    })

  const save = () =>
    run(async () => {
      const res = await window.api.call('einvoice:export', request)
      if (res.ok) {
        setIssues(res.warnings)
        setPath(res.path)
        toast?.({ title: t('einvoice.export.saved'), description: res.path })
      } else if ('issues' in res && res.issues) setIssues(res.issues)
      else setError(einvoiceRefusal(t, res))
    })

  const blocked = issues?.some((i) => i.severity === 'error') ?? false
  const change =
    <V,>(set: (value: V) => void) =>
    (value: V) => {
      set(value)
      reset()
    }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        formKey={path ?? ''}
        className="sm:max-w-xl"
        data-testid="einvoice-export-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('einvoice.export.title', { number: documentNumber })}</DialogTitle>
          <DialogDescription>{t('einvoice.export.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <Field label={t('einvoice.field.format')}>
            {(p) => (
              <FormatSelect
                id={p.id}
                value={format}
                onChange={change(setFormat)}
                testId="einvoice-export-format"
              />
            )}
          </Field>
          <Field
            label={t('einvoice.field.buyerReference')}
            hint={t('einvoice.export.buyerReferenceHint')}
          >
            <Input
              value={buyerReference}
              maxLength={200}
              onChange={(e) => change(setBuyerReference)(e.target.value)}
              data-testid="einvoice-export-reference"
            />
          </Field>
          {documentType === 'sales_credit_note' && (
            <Field label={t('einvoice.export.reason')} hint={t('einvoice.export.reasonHint')}>
              <Input
                value={reason}
                maxLength={500}
                onChange={(e) => change(setReason)(e.target.value)}
                data-testid="einvoice-export-reason"
              />
            </Field>
          )}
          {error && (
            <p
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {error}
            </p>
          )}
          {issues && !blocked && !path && (
            <p
              className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400"
              data-testid="einvoice-export-ready"
            >
              <CircleCheck className="h-4 w-4" aria-hidden />
              {t('einvoice.export.ready')}
            </p>
          )}
          {blocked && <p className="text-sm">{t('einvoice.export.blocked')}</p>}
          {issues && <IssueList issues={issues} />}
          {path && (
            <code
              className="select-all break-all rounded bg-muted px-2 py-1 text-xs"
              data-testid="einvoice-export-path"
            >
              {path}
            </code>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void check()}
            data-testid="einvoice-export-check"
          >
            {t('einvoice.export.check')}
          </Button>
          <Button
            type="button"
            disabled={busy || blocked}
            onClick={() => void save()}
            data-testid="einvoice-export-save"
          >
            {busy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <FileCode2 className="h-4 w-4" aria-hidden />
            )}
            {t('einvoice.export.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
