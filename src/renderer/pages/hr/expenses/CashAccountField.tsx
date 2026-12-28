/** Which cash or bank account the money leaves or enters. */

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import { useCallback, useState } from 'react'
import { useHrData } from '../kit'

/** The picked account code, the first account until one is picked. */
export function useCashAccount() {
  const { data, error } = useHrData(useCallback(() => window.api.call('cashAccounts:list', {}), []))
  const [picked, setPicked] = useState('')
  const accounts = data?.accounts ?? []
  return { accounts, error, code: picked || (accounts[0]?.code ?? ''), setCode: setPicked }
}

export function CashAccountField({ cash }: { cash: ReturnType<typeof useCashAccount> }) {
  const t = useT()
  return (
    <Field label={t('hr.field.cashAccount')} required error={cash.error}>
      {(p) => (
        <Select value={cash.code} onValueChange={cash.setCode}>
          <SelectTrigger id={p.id} data-testid="expense-cash-account">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {cash.accounts.map((account) => (
              <SelectItem key={account.code} value={account.code}>
                {account.code} · {accountName(account.code, account.name)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </Field>
  )
}
