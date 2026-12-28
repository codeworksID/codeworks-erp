/**
 * PartyPickDialog — choose the customer / supplier before "Terima
 * Pembayaran" / "Bayar Tagihan" when started from the list (command
 * palette deep link). Parties with an open balance are listed first.
 */
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { Field } from '@renderer/pages/shared/Field'
import Decimal from 'decimal.js'
import { useEffect, useMemo, useState } from 'react'
import type { Party, PartyBalance, PartyKind } from './partyConfig'

function owed(b: PartyBalance | undefined): Decimal {
  try {
    return new Decimal(b?.outstanding ?? '0')
  } catch {
    return new Decimal(0)
  }
}

export function PartyPickDialog({
  kind,
  open,
  onOpenChange,
  parties,
  balances,
  onPick,
}: {
  kind: PartyKind
  open: boolean
  onOpenChange: (open: boolean) => void
  parties: Party[]
  balances: Map<string, PartyBalance>
  onPick: (party: Party) => void
}) {
  const t = useT()
  const f = useFormatters()
  const isCustomer = kind === 'customer'
  const [value, setValue] = useState('')

  useEffect(() => {
    if (open) setValue('')
  }, [open])

  const options = useMemo(
    () =>
      [...parties]
        .sort(
          (a, b) =>
            owed(balances.get(b.id)).comparedTo(owed(balances.get(a.id))) ||
            a.name.localeCompare(b.name)
        )
        .map((p) => {
          const bal = owed(balances.get(p.id))
          return {
            value: p.id,
            label: p.name,
            description: bal.gt(0)
              ? `${p.code} · ${t('masters.pick.openBalance', { amount: f.money(bal.toFixed(4)) })}`
              : p.code,
          }
        }),
    [parties, balances, f, t]
  )

  const chosen = parties.find((p) => p.id === value) ?? null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="party-pick-dialog">
        <DialogHeader>
          <DialogTitle>
            {isCustomer ? t('masters.pay.receiveTitle') : t('masters.pay.payTitle')}
          </DialogTitle>
          <DialogDescription>
            {isCustomer ? t('masters.pick.customerDesc') : t('masters.pick.supplierDesc')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (chosen) onPick(chosen)
          }}
        >
          <Field
            label={isCustomer ? t('masters.pick.customer') : t('masters.pick.supplier')}
            required
          >
            {(p) => (
              <Combobox
                id={p.id}
                options={options}
                value={value}
                onChange={(v) => setValue(v)}
                placeholder={
                  isCustomer
                    ? t('masters.pick.customerPlaceholder')
                    : t('masters.pick.supplierPlaceholder')
                }
                testId="party-pick"
              />
            )}
          </Field>
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!chosen} data-testid="party-pick-continue">
              {t('masters.pick.continue')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
