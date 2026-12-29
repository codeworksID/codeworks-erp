/**
 * Write, submit or view an expense claim. Receipts can be attached once the
 * claim is saved, so saving keeps the dialog open.
 */
import { AttachmentsPanel } from '@renderer/components/documents/AttachmentsPanel'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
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
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import { useBaseCurrency } from '@renderer/state/Region'
import type { ExpenseClaimDetail, SaveClaimRequest } from '@shared/ipc-modules/expenses'
import { type FormEvent, useCallback, useMemo, useState } from 'react'
import {
  EmployeeField,
  type EmployeeOption,
  HrStatusBadge,
  nowEpoch,
  useClock,
  useHrData,
  useHrForm,
  useIsAdmin,
} from '../kit'
import { ClaimLinesEditor } from './ClaimLinesEditor'
import { draftOf, emptyLine, linesToSend, sumOf } from './claimLines'

interface ClaimDialogProps {
  /** The claim to open; null writes a new one. */
  claimId: string | null
  /** Whose new claim it is; leave out and pass `employees` to pick one. */
  employeeId?: string
  employees?: readonly EmployeeOption[]
  onClose: () => void
  /** Something was stored; the list behind should reload. */
  onChanged: () => void
}

export function ClaimDialog(props: ClaimDialogProps) {
  const [saves, setSaves] = useState(0)
  const onSaved = useCallback(() => setSaves((n) => n + 1), [])
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent formKey={saves} className="max-w-3xl" data-testid="expense-claim-dialog">
        {props.claimId === null ? (
          <ClaimForm {...props} onSaved={onSaved} stored={null} />
        ) : (
          <ExistingClaim {...props} onSaved={onSaved} claimId={props.claimId} />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ExistingClaim(props: ClaimDialogProps & { claimId: string; onSaved: () => void }) {
  const t = useT()
  const { claimId } = props
  const { data, error } = useHrData(
    useCallback(() => window.api.call('expenses:getClaim', { id: claimId }), [claimId])
  )
  if (data) return <ClaimForm {...props} stored={data.claim} />
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('hr.expense.claim')}</DialogTitle>
        <DialogDescription>{error ? '' : t('common.loading')}</DialogDescription>
      </DialogHeader>
      {error && <ErrorNotice message={error} />}
    </>
  )
}

function ClaimForm({
  stored,
  employeeId: ownId = '',
  employees,
  onClose,
  onChanged,
  onSaved,
}: ClaimDialogProps & {
  stored: ExpenseClaimDetail | null
  /** The form stays open; what was typed is stored now. */
  onSaved: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const clock = useClock()
  const form = useHrForm()
  const isAdmin = useIsAdmin()
  const currency = useBaseCurrency()
  const toast = useOptionalToast()?.toast
  const [claim, setClaim] = useState(stored)
  const [pickedEmployee, setPickedEmployee] = useState(ownId)
  const [title, setTitle] = useState(stored?.title ?? '')
  const [note, setNote] = useState(stored?.note ?? '')
  const [advanceId, setAdvanceId] = useState(stored?.advanceId ?? '')
  const [lines, setLines] = useState(() =>
    stored ? stored.lines.map(draftOf) : [emptyLine(clock.dateOf(nowEpoch()))]
  )
  const [confirming, setConfirming] = useState<'delete' | 'cancel' | null>(null)

  const status = claim?.status ?? 'draft'
  const isDraft = status === 'draft'
  const employeeId = claim?.employeeId ?? pickedEmployee
  const sendLines = linesToSend(lines)
  const content = JSON.stringify({ title, note, advanceId, lines: sendLines })
  /** What is stored; submitting saves first when the form differs. */
  const [savedContent, setSavedContent] = useState(stored ? content : null)

  async function store(): Promise<ExpenseClaimDetail | null> {
    if (!sendLines) return null
    const request: SaveClaimRequest = {
      ...(claim ? { id: claim.id } : { employeeId }),
      title,
      note,
      // An advance used up in the meantime is refused, so send only changes.
      ...(advanceId === (claim?.advanceId ?? '') ? {} : { advanceId: advanceId || null }),
      lines: sendLines,
    }
    const res = await form.submit(() => window.api.call('expenses:saveClaim', request))
    if (!res) return null
    setClaim(res.claim)
    setSavedContent(content)
    onSaved()
    onChanged()
    return res.claim
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    if (form.saving || !ready) return
    if (await store()) toast?.({ title: t('hr.expense.saved') })
  }

  async function submitClaim() {
    const current = claim && content === savedContent ? claim : await store()
    if (!current) return
    const { id } = current
    if (!(await form.submit(() => window.api.call('expenses:submitClaim', { id })))) return
    toast?.({ title: t('hr.expense.submitted') })
    onChanged()
    onClose()
  }

  async function remove() {
    if (!claim || !confirming) return
    const { id } = claim
    const done =
      confirming === 'delete'
        ? await form.submit(() => window.api.call('expenses:deleteClaim', { id }))
        : await form.submit(() => window.api.call('expenses:cancelClaim', { id }))
    setConfirming(null)
    if (!done) return
    onChanged()
    onClose()
  }

  const ready = employeeId !== '' && title.trim() !== '' && sendLines !== null
  return (
    <form onSubmit={(e) => void save(e)} className="flex min-w-0 flex-col gap-4">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          {t(claim ? 'hr.expense.claim' : 'hr.expense.new')}
          {claim && <HrStatusBadge status={status} />}
        </DialogTitle>
        <DialogDescription>
          {claim ? `${claim.employeeName} · ${claim.employeeCode}` : t('hr.expense.newBody')}
        </DialogDescription>
      </DialogHeader>
      <div className="flex max-h-[65vh] min-w-0 flex-col gap-4 overflow-y-auto pr-1">
        {isDraft ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              {employees && !claim && (
                <EmployeeField
                  employees={employees.filter((o) => o.isActive)}
                  value={pickedEmployee}
                  onChange={(id) => {
                    setPickedEmployee(id)
                    setAdvanceId('')
                  }}
                  required
                  className="sm:col-span-2"
                  testId="expense-employee"
                />
              )}
              <Field label={t('hr.expense.title')} required className="sm:col-span-2">
                <Input
                  value={title}
                  maxLength={200}
                  onChange={(e) => setTitle(e.target.value)}
                  data-testid="expense-title"
                />
              </Field>
              <Field label={t('hr.field.note')}>
                <Input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
              </Field>
              {employeeId && (
                <AdvanceField
                  key={employeeId}
                  employeeId={employeeId}
                  value={advanceId}
                  onChange={setAdvanceId}
                />
              )}
            </div>
            <ClaimLinesEditor lines={lines} stored={claim?.lines ?? []} onChange={setLines} />
            <p className="text-right text-sm font-semibold" data-testid="expense-total">
              {t('hr.expense.total', {
                amount: f.money(sumOf(lines.map((line) => line.amount)), currency),
              })}
            </p>
          </>
        ) : (
          claim && <ClaimSummary claim={claim} />
        )}
        {claim ? (
          <AttachmentsPanel
            entity="expense_claim"
            entityId={claim.id}
            readOnly={!isAdmin && !isDraft && status !== 'submitted'}
            testId="expense-receipts"
          />
        ) : (
          <p className="text-sm text-muted-foreground">{t('hr.expense.receiptsAfterSave')}</p>
        )}
      </div>
      {form.error && <ErrorNotice message={form.error} testId="expense-dialog-error" />}
      <DialogFooter className="gap-2">
        {claim && isDraft && (
          <Button
            type="button"
            variant="ghost"
            className="text-destructive hover:text-destructive sm:mr-auto"
            disabled={form.saving}
            onClick={() => setConfirming('delete')}
            data-testid="expense-delete"
          >
            {t('common.delete')}
          </Button>
        )}
        {claim && status === 'submitted' && (
          <Button
            type="button"
            variant="ghost"
            className="text-destructive hover:text-destructive sm:mr-auto"
            disabled={form.saving}
            onClick={() => setConfirming('cancel')}
            data-testid="expense-cancel"
          >
            {t('hr.expense.withdraw')}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.close')}
        </Button>
        {isDraft && (
          <>
            <Button
              type="submit"
              variant="outline"
              disabled={form.saving || !ready}
              data-testid="expense-save"
            >
              {t(form.saving ? 'common.saving' : 'hr.expense.saveDraft')}
            </Button>
            <Button
              type="button"
              disabled={form.saving || !ready}
              onClick={() => void submitClaim()}
              data-testid="expense-submit"
            >
              {t('hr.expense.submit')}
            </Button>
          </>
        )}
      </DialogFooter>
      {confirming && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setConfirming(null)}
          title={t(`hr.expense.${confirming}Title`)}
          description={t(`hr.expense.${confirming}Body`, { title })}
          variant="destructive"
          confirmLabel={t(confirming === 'delete' ? 'common.delete' : 'hr.expense.withdraw')}
          cancelLabel={t('common.back')}
          onConfirm={remove}
          testId="expense-confirm"
        />
      )}
    </form>
  )
}

/** Which open advance the claim is taken from; hidden when there is none. */
function AdvanceField({
  employeeId,
  value,
  onChange,
}: {
  employeeId: string
  value: string
  onChange: (advanceId: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  const currency = useBaseCurrency()
  const { data } = useHrData(
    useCallback(
      () => window.api.call('expenses:listAdvances', { employeeId, status: 'open' }),
      [employeeId]
    )
  )
  const options = useMemo(() => {
    const open = (data?.advances ?? []).map((a) => ({
      value: a.id,
      label: t('hr.expense.advanceOption', {
        date: f.date(a.issuedAtUtc),
        open: f.money(a.open, currency),
      }),
    }))
    if (!data || !value || open.some((o) => o.value === value)) return open
    return [{ value, label: t('hr.expense.advanceClosed') }, ...open]
  }, [data, value, t, f, currency])
  if (options.length === 0) return null
  return (
    <Field label={t('hr.field.advance')} hint={t('hr.expense.advanceHint')}>
      {(p) => (
        <Combobox
          {...p}
          options={options}
          value={value}
          onChange={onChange}
          clearable
          testId="expense-advance"
        />
      )}
    </Field>
  )
}

function ClaimSummary({ claim }: { claim: ExpenseClaimDetail }) {
  const t = useT()
  const f = useFormatters()
  const currency = useBaseCurrency()
  const isPosted = claim.approvedAtUtc !== null
  const totals: [string, string][] = [
    [t('hr.expense.sum.total'), claim.total],
    [t('hr.expense.sum.tax'), claim.taxTotal],
    ...(isPosted
      ? ([
          [t('hr.expense.sum.advance'), claim.settledFromAdvance],
          ...(claim.status === 'approved' ? [[t('hr.expense.sum.payable'), claim.payable]] : []),
        ] as [string, string][])
      : []),
  ]
  return (
    <>
      <div>
        <p className="font-medium">{claim.title}</p>
        {claim.note && <p className="text-sm text-muted-foreground">{claim.note}</p>}
        {claim.decidedByName && claim.decidedAt !== null && (
          <p className="text-sm text-muted-foreground" data-testid="expense-decision">
            {t('hr.decide.by', { name: claim.decidedByName, date: f.date(claim.decidedAt) })}
            {claim.decisionNote && `: ${claim.decisionNote}`}
          </p>
        )}
        {claim.paidAtUtc !== null && (
          <p className="text-sm text-muted-foreground">
            {t('hr.expense.paidOn', { date: f.date(claim.paidAtUtc) })}
          </p>
        )}
      </div>
      <ul className="divide-y rounded-md border text-sm">
        {claim.lines.map((line) => (
          <li key={line.id} className="flex justify-between gap-3 px-3 py-2">
            <span className="min-w-0">
              <span className="block break-words">
                {line.categoryName}
                {line.description && `: ${line.description}`}
              </span>
              <span className="block text-xs text-muted-foreground">
                {f.date(line.expenseDate)}
              </span>
            </span>
            <span className="shrink-0 tabular-nums">{f.money(line.amount, currency)}</span>
          </li>
        ))}
      </ul>
      <dl className="ml-auto grid grid-cols-[auto_auto] gap-x-6 gap-y-1 text-sm">
        {totals.map(([label, amount]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-right tabular-nums">{f.money(amount, currency)}</dd>
          </div>
        ))}
      </dl>
    </>
  )
}
