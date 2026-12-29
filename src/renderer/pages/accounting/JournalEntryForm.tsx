/**
 * JournalEntryForm — create / edit a manual double-entry journal.
 *
 *   - Real <form>: Enter submits, Ctrl+S saves, "Simpan & Baru" keeps the
 *     dialog open with a fresh draft.
 *   - Lines: searchable account Combobox + MoneyInput debit / credit.
 *     Typing a debit clears the credit on the same line (single-sided).
 *   - Live balance indicator: Σdebit vs Σcredit (decimal.js) — green
 *     "Seimbang" or red "Selisih Rp …". Save stays disabled while the
 *     entry is invalid and the reason is shown next to the button.
 *   - Adding a line pre-fills the amount that balances the entry.
 *   - Server errors (period closed, unbalanced, single-sided…) show as an
 *     inline banner with translated copy.
 *
 * Immutable updates only: every edit replaces the line object.
 */

import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Combobox, type ComboboxOption } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { dateInputToEpochSeconds, toDateInputValue, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { Account, JournalEntry } from '@shared/ipc'
import Decimal from 'decimal.js'
import { Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'

export interface JournalLineDraft {
  key: string
  accountId: string
  debit: string
  credit: string
}

export interface JournalDraft {
  date: string
  memo: string
  lines: JournalLineDraft[]
}

let lineSeq = 0
function newLine(partial: Partial<JournalLineDraft> = {}): JournalLineDraft {
  lineSeq += 1
  return { key: `jl-${lineSeq}`, accountId: '', debit: '', credit: '', ...partial }
}

/** A fresh draft — always new objects (never a shared constant). */
export function emptyJournalDraft(now: Date = new Date()): JournalDraft {
  return { date: toDateInputValue(now), memo: '', lines: [newLine(), newLine()] }
}

function draftFromEntry(entry: JournalEntry): JournalDraft {
  const lines = entry.lines.map((l) =>
    newLine({
      accountId: l.accountId,
      debit: new Decimal(l.debit || '0').isZero() ? '' : new Decimal(l.debit).toFixed(),
      credit: new Decimal(l.credit || '0').isZero() ? '' : new Decimal(l.credit).toFixed(),
    })
  )
  while (lines.length < 2) lines.push(newLine())
  return { date: toDateInputValue(entry.tsUtc), memo: entry.memo, lines }
}

function dec(v: string): Decimal {
  try {
    const d = new Decimal(v.trim() === '' ? '0' : v)
    return d.isFinite() ? d : new Decimal(0)
  } catch {
    return new Decimal(0)
  }
}

export interface JournalTotals {
  debit: Decimal
  credit: Decimal
  difference: Decimal
  balanced: boolean
}

/** Σdebit / Σcredit of a draft (decimal-exact). */
export function journalTotals(lines: readonly JournalLineDraft[]): JournalTotals {
  let debit = new Decimal(0)
  let credit = new Decimal(0)
  for (const l of lines) {
    debit = debit.plus(dec(l.debit))
    credit = credit.plus(dec(l.credit))
  }
  const difference = debit.minus(credit)
  return { debit, credit, difference, balanced: difference.isZero() && !debit.isZero() }
}

/** The first reason the draft can't be saved (i18n key), or null when valid. */
export function journalProblem(draft: JournalDraft): string | null {
  if (!draft.date) return 'accounting.form.problem.date'
  if (!draft.memo.trim()) return 'accounting.form.problem.memo'
  const used = draft.lines.filter(
    (l) => l.accountId || !dec(l.debit).isZero() || !dec(l.credit).isZero()
  )
  if (used.some((l) => !l.accountId)) return 'accounting.form.problem.account'
  if (used.some((l) => !dec(l.debit).isZero() && !dec(l.credit).isZero()))
    return 'accounting.form.problem.bothSides'
  if (used.some((l) => dec(l.debit).isZero() && dec(l.credit).isZero()))
    return 'accounting.form.problem.amount'
  if (used.length < 2) return 'accounting.form.problem.twoLines'
  const totals = journalTotals(used)
  if (totals.debit.isZero()) return 'accounting.form.problem.amount'
  if (!totals.balanced) return 'accounting.form.problem.unbalanced'
  return null
}

export interface JournalEntryFormProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  accounts: readonly Account[]
  /** Entry being edited (manual entries only); null = new entry. */
  editing: JournalEntry | null
  /** Called after a successful save (reload lists). */
  onSaved: () => void | Promise<void>
}

export function JournalEntryForm({
  open,
  onOpenChange,
  accounts,
  editing,
  onSaved,
}: JournalEntryFormProps) {
  const t = useT()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [draft, setDraft] = useState<JournalDraft>(() => emptyJournalDraft())
  const [formKey, setFormKey] = useState(0)
  const [initial, setInitial] = useState<string>('')
  const [serverError, setServerError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const keepOpenRef = useRef(false)

  // Reset the draft each time the dialog opens.
  useEffect(() => {
    if (!open) return
    const next = editing ? draftFromEntry(editing) : emptyJournalDraft()
    setDraft(next)
    setInitial(JSON.stringify({ ...next, lines: next.lines.map(({ key: _k, ...l }) => l) }))
    setServerError(null)
  }, [open, editing])

  const dirty =
    open &&
    initial !== '' &&
    JSON.stringify({ ...draft, lines: draft.lines.map(({ key: _k, ...l }) => l) }) !== initial
  const guard = useUnsavedChangesGuard(dirty)

  const accountOptions = useMemo<ComboboxOption[]>(
    () =>
      accounts
        .filter((a) => a.isActive || draft.lines.some((l) => l.accountId === a.id))
        .slice()
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((a) => ({
          value: a.id,
          label: `${a.code} · ${a.name}`,
          description: t(`accounting.types.${a.type}`),
        })),
    [accounts, draft.lines, t]
  )

  const totals = useMemo(() => journalTotals(draft.lines), [draft.lines])
  const problem = journalProblem(draft)

  const updateLine = (key: string, patch: Partial<JournalLineDraft>) => {
    setDraft((d) => ({
      ...d,
      lines: d.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)),
    }))
  }

  const addLine = () => {
    setDraft((d) => {
      const diff = journalTotals(d.lines).difference
      const fill = diff.isZero()
        ? {}
        : diff.isPositive()
          ? { credit: diff.toFixed() }
          : { debit: diff.abs().toFixed() }
      return { ...d, lines: [...d.lines, newLine(fill)] }
    })
  }

  const removeLine = (key: string) => {
    setDraft((d) => ({ ...d, lines: d.lines.filter((l) => l.key !== key) }))
  }

  const save = useCallback(
    async (keepOpen: boolean) => {
      if (busy || journalProblem(draft) !== null) return
      setBusy(true)
      setServerError(null)
      try {
        const lines = draft.lines
          .filter((l) => l.accountId)
          .map((l) => ({
            accountId: l.accountId,
            debit: dec(l.debit).toFixed(),
            credit: dec(l.credit).toFixed(),
            currencyCode: baseCurrency(),
          }))
        const tsUtc = entryTimestamp(draft.date, editing)
        const memo = draft.memo.trim()
        const res = editing
          ? await window.api.updateJournalEntry({ id: editing.id, memo, tsUtc, lines })
          : await window.api.postJournalEntry({ tsUtc, memo, lines })
        if (!res.ok) {
          setServerError(journalErrorMessage(t, res))
          return
        }
        toast?.({ title: editing ? t('accounting.entryUpdated') : t('accounting.entrySaved') })
        await onSaved()
        if (keepOpen && !editing) {
          const next = emptyJournalDraft()
          setFormKey((n) => n + 1)
          setDraft(next)
          setInitial(JSON.stringify({ ...next, lines: next.lines.map(({ key: _k, ...l }) => l) }))
        } else {
          guard.allowNextNavigation()
          onOpenChange(false)
        }
      } catch (err) {
        setServerError(plainError(err))
      } finally {
        setBusy(false)
      }
    },
    [busy, draft, editing, guard, onOpenChange, onSaved, t, toast]
  )

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const keep = keepOpenRef.current
    keepOpenRef.current = false
    void save(keep)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent formKey={formKey} className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {editing ? t('accounting.editEntry') : t('accounting.newEntry')}
          </DialogTitle>
          <DialogDescription>
            {editing ? t('accounting.editEntryDesc') : t('accounting.newEntryDesc')}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={onSubmit}
          onKeyDown={onKeyDown}
          className="flex flex-col gap-4"
          data-testid="accounting-journal-form"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[10rem_1fr]">
            <Field label={t('accounting.date')} required>
              <Input
                type="date"
                value={draft.date}
                onChange={(e) => setDraft((d) => ({ ...d, date: e.target.value }))}
                data-testid="accounting-journal-date"
              />
            </Field>
            <Field label={t('accounting.form.memo')} required>
              <Input
                value={draft.memo}
                onChange={(e) => setDraft((d) => ({ ...d, memo: e.target.value }))}
                placeholder={t('accounting.form.memoPlaceholder')}
                data-testid="accounting-journal-memo"
              />
            </Field>
          </div>

          <div className="rounded-md border">
            <div className="grid grid-cols-[1fr_9rem_9rem_2.25rem] gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
              <span>{t('accounting.account')}</span>
              <span className="text-right">{t('accounting.debit')}</span>
              <span className="text-right">{t('accounting.credit')}</span>
              <span className="sr-only">{t('accounting.actions')}</span>
            </div>
            <div className="flex flex-col divide-y">
              {draft.lines.map((line, idx) => (
                <div
                  key={line.key}
                  className="grid grid-cols-[1fr_9rem_9rem_2.25rem] items-center gap-2 px-3 py-2"
                  data-testid={`accounting-journal-line-${idx}`}
                >
                  <Combobox
                    options={accountOptions}
                    value={line.accountId}
                    onChange={(v) => updateLine(line.key, { accountId: v })}
                    placeholder={t('accounting.selectAccount')}
                    searchPlaceholder={t('accounting.form.searchAccount')}
                    aria-label={t('accounting.form.lineAccount', { n: idx + 1 })}
                    testId={`accounting-journal-account-${idx}`}
                  />
                  <MoneyInput
                    value={line.debit}
                    onChange={(v) =>
                      updateLine(
                        line.key,
                        dec(v).isZero() ? { debit: v } : { debit: v, credit: '' }
                      )
                    }
                    aria-label={t('accounting.form.lineDebit', { n: idx + 1 })}
                    placeholder="0"
                    currency="base"
                    data-testid={`accounting-journal-debit-${idx}`}
                  />
                  <MoneyInput
                    value={line.credit}
                    onChange={(v) =>
                      updateLine(
                        line.key,
                        dec(v).isZero() ? { credit: v } : { credit: v, debit: '' }
                      )
                    }
                    aria-label={t('accounting.form.lineCredit', { n: idx + 1 })}
                    placeholder="0"
                    currency="base"
                    data-testid={`accounting-journal-credit-${idx}`}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground hover:text-destructive"
                    disabled={draft.lines.length <= 2}
                    onClick={() => removeLine(line.key)}
                    aria-label={t('accounting.form.removeLine', { n: idx + 1 })}
                    data-testid={`accounting-journal-remove-${idx}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
            </div>
            <div className="grid grid-cols-[1fr_9rem_9rem_2.25rem] items-center gap-2 border-t bg-muted/30 px-3 py-2 text-sm">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit gap-1"
                onClick={addLine}
                data-testid="accounting-journal-add-line"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('accounting.addLine')}
              </Button>
              <span
                className="text-right font-semibold tabular-nums"
                data-testid="accounting-journal-total-debit"
              >
                {f.money(totals.debit.toFixed())}
              </span>
              <span
                className="text-right font-semibold tabular-nums"
                data-testid="accounting-journal-total-credit"
              >
                {f.money(totals.credit.toFixed())}
              </span>
              <span />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {totals.balanced ? (
              <Badge variant="success" dot data-testid="accounting-journal-balance">
                {t('accounting.form.balanced')}
              </Badge>
            ) : (
              <Badge
                variant={
                  totals.debit.isZero() && totals.credit.isZero() ? 'secondary' : 'destructive'
                }
                data-testid="accounting-journal-balance"
              >
                {totals.debit.isZero() && totals.credit.isZero()
                  ? t('accounting.form.noAmounts')
                  : t('accounting.form.difference', {
                      amount: f.money(totals.difference.abs().toFixed()),
                    })}
              </Badge>
            )}
            {problem && (
              <p
                className="text-xs text-muted-foreground"
                data-testid="accounting-journal-problem"
                aria-live="polite"
              >
                {t(problem)}
              </p>
            )}
          </div>

          {serverError && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
              data-testid="accounting-journal-error"
            >
              {serverError}
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {!editing && (
              <Button
                type="submit"
                variant="outline"
                disabled={busy || problem !== null}
                onClick={() => {
                  keepOpenRef.current = true
                }}
                data-testid="accounting-journal-save-new"
              >
                {t('accounting.form.saveAndNew')}
              </Button>
            )}
            <Button
              type="submit"
              disabled={busy || problem !== null}
              className={cn(busy && 'opacity-80')}
              data-testid="accounting-journal-post"
              title={problem ? t(problem) : undefined}
            >
              {busy ? t('accounting.form.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Epoch seconds for the chosen date: the original timestamp when an edit
 * keeps its date, otherwise local midnight of that day.
 */
export function entryTimestamp(
  date: string,
  editing: JournalEntry | null,
  now = new Date()
): number {
  if (editing && toDateInputValue(editing.tsUtc) === date) return editing.tsUtc
  return dateInputToEpochSeconds(date) ?? Math.floor(now.getTime() / 1000)
}

/** Translated copy for journal post/update failures. */
export function journalErrorMessage(
  t: (key: string, vars?: Record<string, string | number>) => string,
  res: { code?: string | undefined; message?: string | undefined }
): string {
  switch (res.code) {
    case 'ACCOUNTING_UNBALANCED_JOURNAL':
      return t('accounting.unbalanced')
    case 'ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED':
      return t('accounting.singleSided')
    case 'ACCOUNTING_ACCOUNT_INACTIVE':
      return t('accounting.form.error.inactive')
    case 'ACCOUNTING_ACCOUNT_NOT_FOUND':
      return t('accounting.form.error.accountNotFound')
    case 'ACCOUNTING_ENTRY_IMMUTABLE':
    case 'ACCOUNTING_SYSTEM_REF_TYPE':
      return t('accounting.form.error.immutable')
    default:
      return businessErrorMessage(t, res)
  }
}
