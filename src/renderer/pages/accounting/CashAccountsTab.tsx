/**
 * Accounting › Cash & bank — every cash / bank account with its balance.
 * Admins add more (each gets its own 11xx ledger account), rename them,
 * record the bank and account number, or deactivate an empty one.
 * Payments can pay from / into any active one.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import type { CashAccountInfo } from '@shared/ipc-modules/bank'
import { Landmark, Plus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

interface Draft {
  accountId: string | null
  name: string
  kind: 'cash' | 'bank'
  bankName: string
  accountNumber: string
  isActive: boolean
}

const NEW_DRAFT: Draft = {
  accountId: null,
  name: '',
  kind: 'bank',
  bankName: '',
  accountNumber: '',
  isActive: true,
}

export function CashAccountsTab() {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const auth = useOptionalAuth()
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  const [accounts, setAccounts] = useState<CashAccountInfo[]>([])
  const [asOf, setAsOf] = useState<number | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await window.api.call('cashAccounts:list', { includeInactive: true })
      if (!res.ok) return
      setAccounts(res.accounts)
      setAsOf(res.asOf)
    } catch {
      // leave the list as it is
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function save() {
    if (!draft) return
    if (!draft.name.trim()) {
      setError(t('cash.nameRequired'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const details = {
        bankName: draft.kind === 'bank' ? draft.bankName.trim() || null : null,
        accountNumber: draft.kind === 'bank' ? draft.accountNumber.trim() || null : null,
      }
      const res =
        draft.accountId === null
          ? await window.api.call('cashAccounts:create', {
              name: draft.name.trim(),
              kind: draft.kind,
              ...details,
            })
          : await window.api.call('cashAccounts:update', {
              accountId: draft.accountId,
              name: draft.name.trim(),
              isActive: draft.isActive,
              ...details,
            })
      if (!res.ok) {
        setError(
          res.message.includes('cash_account_has_balance') ? t('cash.hasBalance') : plainError(res)
        )
        return
      }
      toast?.({
        title: t('cash.saved'),
        description: `${res.account.code} · ${accountName(res.account.code, res.account.name)}`,
      })
      setDraft(null)
      await load()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="cash-accounts-tab">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t('cash.desc')}</p>
        {isAdmin && (
          <Button
            size="sm"
            onClick={() => {
              setError(null)
              setDraft({ ...NEW_DRAFT })
            }}
            data-testid="cash-add"
          >
            <Plus className="size-4" aria-hidden />
            {t('cash.add')}
          </Button>
        )}
      </div>
      <div className="min-h-48 flex-1 overflow-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('cash.col.code')}</th>
              <th className="px-3 py-2">{t('cash.col.name')}</th>
              <th className="px-3 py-2">{t('cash.col.kind')}</th>
              <th className="px-3 py-2">{t('cash.col.bank')}</th>
              <th className="px-3 py-2 text-right">
                {asOf ? t('accounting.balanceAsOf', { asOf: f.date(asOf) }) : t('cash.col.balance')}
              </th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr
                key={a.accountId}
                className={a.isActive ? 'border-t' : 'border-t text-muted-foreground'}
                data-testid={`cash-row-${a.code}`}
              >
                <td className="px-3 py-2 font-mono">{a.code}</td>
                <td className="px-3 py-2">
                  <span className="flex items-center gap-2">
                    <Landmark className="size-4 text-muted-foreground" aria-hidden />
                    {accountName(a.code, a.name)}
                    {!a.isActive && <span className="text-xs">({t('cash.inactive')})</span>}
                  </span>
                </td>
                <td className="px-3 py-2">{t(`cash.kind.${a.kind}`)}</td>
                <td className="px-3 py-2">
                  {[a.bankName, a.accountNumber].filter(Boolean).join(' · ') || '–'}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{f.amount(a.balance)}</td>
                <td className="px-3 py-2 text-right">
                  {isAdmin && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setError(null)
                        setDraft({
                          accountId: a.accountId,
                          name: a.name,
                          kind: a.kind,
                          bankName: a.bankName ?? '',
                          accountNumber: a.accountNumber ?? '',
                          isActive: a.isActive,
                        })
                      }}
                      data-testid={`cash-edit-${a.code}`}
                    >
                      {t('common.edit')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={draft !== null} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{draft?.accountId ? t('cash.edit') : t('cash.add')}</DialogTitle>
            <DialogDescription>{t('cash.dialogDesc')}</DialogDescription>
          </DialogHeader>
          {draft && (
            <div className="grid gap-3">
              <Field label={t('cash.col.name')} required>
                <Input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder={t('cash.namePlaceholder')}
                  data-testid="cash-name"
                />
              </Field>
              <Field label={t('cash.col.kind')}>
                {(p) => (
                  <Select
                    value={draft.kind}
                    disabled={draft.accountId !== null}
                    onValueChange={(v) =>
                      setDraft({ ...draft, kind: v === 'cash' ? 'cash' : 'bank' })
                    }
                  >
                    <SelectTrigger id={p.id} data-testid="cash-kind">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="bank">{t('cash.kind.bank')}</SelectItem>
                      <SelectItem value="cash">{t('cash.kind.cash')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
              {draft.kind === 'bank' && (
                <>
                  <Field label={t('cash.bankName')}>
                    <Input
                      value={draft.bankName}
                      onChange={(e) => setDraft({ ...draft, bankName: e.target.value })}
                      placeholder="BCA / Mandiri / BRI"
                      data-testid="cash-bank-name"
                    />
                  </Field>
                  <Field label={t('cash.accountNumber')}>
                    <Input
                      value={draft.accountNumber}
                      onChange={(e) => setDraft({ ...draft, accountNumber: e.target.value })}
                      className="font-mono"
                      data-testid="cash-account-number"
                    />
                  </Field>
                </>
              )}
              {draft.accountId !== null && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.isActive}
                    onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
                    data-testid="cash-active"
                  />
                  {t('cash.active')}
                </label>
              )}
              {error && (
                <p role="alert" className="text-sm text-destructive" data-testid="cash-error">
                  {error}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void save()} disabled={busy} data-testid="cash-save">
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
