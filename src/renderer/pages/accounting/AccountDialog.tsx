/**
 * AccountDialog — create a chart-of-accounts entry, or edit name / type /
 * parent of an existing one (the code is immutable once created) and
 * deactivate it (with confirmation).
 */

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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import type { Account, AccountType } from '@shared/ipc'
import { type FormEvent, useEffect, useMemo, useState } from 'react'

export const ACCOUNT_TYPES: readonly AccountType[] = [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
]

interface Draft {
  code: string
  name: string
  type: AccountType
  parentId: string
}

export interface AccountDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  accounts: readonly Account[]
  /** Account being edited; null = create. */
  account: Account | null
  onSaved: (account: Account | null) => void | Promise<void>
}

export function AccountDialog({
  open,
  onOpenChange,
  accounts,
  account,
  onSaved,
}: AccountDialogProps) {
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  const [draft, setDraft] = useState<Draft>({ code: '', name: '', type: 'asset', parentId: '' })
  const [codeError, setCodeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmDeactivate, setConfirmDeactivate] = useState(false)

  useEffect(() => {
    if (!open) return
    setDraft(
      account
        ? {
            code: account.code,
            name: account.name,
            type: account.type,
            parentId: account.parentId ?? '',
          }
        : { code: '', name: '', type: 'asset', parentId: '' }
    )
    setCodeError(null)
    setError(null)
  }, [open, account])

  const parentOptions = useMemo(
    () =>
      accounts
        .filter((a) => a.id !== account?.id)
        .slice()
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((a) => ({ value: a.id, label: `${a.code} · ${a.name}` })),
    [accounts, account]
  )

  const missing = !draft.code.trim() || !draft.name.trim()

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (missing || busy) return
    setBusy(true)
    setError(null)
    setCodeError(null)
    try {
      if (account) {
        const res = await window.api.updateAccount({
          id: account.id,
          name: draft.name.trim(),
          type: draft.type,
          parentId: draft.parentId || null,
        })
        if (!res.ok) {
          setError(
            res.code === 'ACCOUNTING_INVALID_ACCOUNT_TYPE'
              ? t('accounting.invalidType')
              : businessErrorMessage(t, res)
          )
          return
        }
        toast?.({ title: t('accounting.accountUpdated'), description: res.account.code })
        await onSaved(res.account)
      } else {
        const payload: { code: string; name: string; type: string; parentId?: string } = {
          code: draft.code.trim(),
          name: draft.name.trim(),
          type: draft.type,
        }
        if (draft.parentId) payload.parentId = draft.parentId
        const res = await window.api.createAccount(payload)
        if (!res.ok) {
          if (res.code === 'ACCOUNTING_ACCOUNT_CODE_EXISTS')
            setCodeError(t('accounting.codeDuplicate'))
          else if (res.code === 'ACCOUNTING_INVALID_ACCOUNT_TYPE')
            setError(t('accounting.invalidType'))
          else setError(businessErrorMessage(t, res))
          return
        }
        toast?.({ title: t('accounting.accountSaved'), description: res.account.code })
        await onSaved(res.account)
      }
      onOpenChange(false)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  const deactivate = async () => {
    if (!account) return
    try {
      const res = await window.api.deactivateAccount({ id: account.id })
      if (!res.ok) {
        setError(businessErrorMessage(t, res))
        return
      }
      toast?.({ title: t('accounting.accountDeactivated'), description: account.code })
      await onSaved(null)
      onOpenChange(false)
    } catch (err) {
      setError(plainError(err))
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {account ? t('accounting.editAccount') : t('accounting.newAccount')}
            </DialogTitle>
            <DialogDescription>
              {account ? t('accounting.editAccountDesc') : t('accounting.newAccountDesc')}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="flex flex-col gap-3">
            <Field
              label={t('accounting.code')}
              required
              error={codeError}
              hint={account ? t('accounting.codeLocked') : undefined}
            >
              <Input
                value={draft.code}
                onChange={(e) => setDraft((d) => ({ ...d, code: e.target.value }))}
                disabled={account !== null}
                data-testid="accounting-code-input"
              />
            </Field>
            <Field label={t('accounting.name')} required>
              <Input
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                data-testid="accounting-name-input"
              />
            </Field>
            <Field label={t('accounting.type')}>
              <Select
                value={draft.type}
                onValueChange={(v) => setDraft((d) => ({ ...d, type: v as AccountType }))}
              >
                <SelectTrigger data-testid="accounting-type-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ACCOUNT_TYPES.map((ty) => (
                    <SelectItem key={ty} value={ty}>
                      {t(`accounting.types.${ty}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label={t('accounting.parent')}>
              {(p) => (
                <Combobox
                  {...p}
                  options={parentOptions}
                  value={draft.parentId}
                  onChange={(v) => setDraft((d) => ({ ...d, parentId: v }))}
                  placeholder={t('accounting.noParent')}
                  clearable
                  testId="accounting-parent-select"
                />
              )}
            </Field>
            {error && (
              <div
                role="alert"
                className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {error}
              </div>
            )}
            <DialogFooter className="gap-2 pt-2">
              {account?.isActive && (
                <Button
                  type="button"
                  variant="destructive"
                  className="sm:mr-auto"
                  onClick={() => setConfirmDeactivate(true)}
                  disabled={busy}
                  data-testid="accounting-deactivate"
                >
                  {t('accounting.deactivate')}
                </Button>
              )}
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="submit"
                disabled={busy || missing}
                title={missing ? t('accounting.form.problem.codeName') : undefined}
                data-testid="accounting-create"
              >
                {t('common.save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmDeactivate}
        onOpenChange={setConfirmDeactivate}
        title={t('accounting.deactivateTitle')}
        description={t('accounting.deactivateBody', {
          account: account ? `${account.code} · ${account.name}` : '',
        })}
        confirmLabel={t('accounting.deactivate')}
        variant="destructive"
        onConfirm={deactivate}
        testId="accounting-deactivate-confirm"
      />
    </>
  )
}
