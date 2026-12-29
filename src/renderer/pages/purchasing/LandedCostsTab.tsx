/**
 * Landed costs: spread freight, duty and other charges across the goods of
 * a received goods receipt or a posted direct vendor bill. Drafts preview
 * the allocation before posting raises average costs and books the journal.
 */

import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { Combobox, type ComboboxOption } from '@renderer/components/ui/combobox'
import { askDelete, askVoid } from '@renderer/components/ui/confirm-host'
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
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { toDateInput, todayInput, toEpoch, useAct } from '@renderer/pages/commerce/kit'
import { Field } from '@renderer/pages/shared/Field'
import type { Account, InventoryItem, VendorBill, VendorBillLine } from '@shared/ipc'
import type { ReceiptInfo } from '@shared/ipc-modules/fulfilment'
import type { LandedCost, LandedCostInput } from '@shared/ipc-modules/stock'
import { CheckCircle2, Pencil, Plus, Trash2, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

type TargetType = LandedCost['targetType']
type StatusFilter = 'all' | LandedCost['status']
type ChargeInput = LandedCostInput['charges'][number]

export interface LandedCostPrefill {
  targetType: TargetType
  targetId: string
}

type DialogState =
  | { mode: 'create'; prefill?: LandedCostPrefill | null | undefined }
  | { mode: 'edit'; cost: LandedCost }
  | null

type ChargeDraft =
  | {
      key: string
      kind: 'bill_line'
      vendorBillLineId: string
      description: string
      amount: string
    }
  | {
      key: string
      kind: 'manual'
      description: string
      amount: string
      accountCode: string
    }

interface ServiceLineOption {
  vendorBillLineId: string
  billNumber: string
  description: string
  amount: string
}

function targetValueOf(targetType: TargetType, targetId: string): string {
  return `${targetType}:${targetId}`
}

function parseTarget(value: string): LandedCostPrefill | null {
  const idx = value.indexOf(':')
  if (idx <= 0) return null
  const targetType = value.slice(0, idx)
  const targetId = value.slice(idx + 1)
  if ((targetType !== 'goods_receipt' && targetType !== 'vendor_bill') || !targetId) return null
  return { targetType, targetId }
}

function methodLabel(t: (key: string) => string, method: LandedCost['method']): string {
  if (method === 'qty') return t('landed.method.qty')
  if (method === 'value') return t('landed.method.value')
  return t('landed.method.weight')
}

function targetTypeLabel(t: (key: string) => string, targetType: TargetType): string {
  return t(
    targetType === 'goods_receipt'
      ? 'landed.targetType.goods_receipt'
      : 'landed.targetType.vendor_bill'
  )
}

export function LandedCostsTab(props: {
  prefill?: LandedCostPrefill | null | undefined
  onPrefillConsumed?: (() => void) | undefined
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const statusFilterRef = useRef(statusFilter)
  statusFilterRef.current = statusFilter
  const [rows, setRows] = useState<LandedCost[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState>(null)
  const loadSeq = useRef(0)
  const aliveRef = useRef(true)
  const onPrefillConsumedRef = useRef(props.onPrefillConsumed)
  onPrefillConsumedRef.current = props.onPrefillConsumed

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const load = useCallback(
    async (filter: StatusFilter) => {
      const seq = ++loadSeq.current
      setLoading(true)
      const req: { status?: LandedCost['status'] } = filter === 'all' ? {} : { status: filter }
      const res = await act(window.api.call('landedCosts:list', req))
      if (!aliveRef.current || seq !== loadSeq.current) return
      if (res) setRows(res.landedCosts)
      setLoading(false)
    },
    [act]
  )

  useEffect(() => {
    void load(statusFilter)
  }, [load, statusFilter])

  useEffect(() => {
    if (!props.prefill) return
    setDialog({ mode: 'create', prefill: props.prefill })
    onPrefillConsumedRef.current?.()
  }, [props.prefill])

  const postCost = async (id: string) => {
    setBusyId(id)
    const res = await act(window.api.call('landedCosts:post', { id }))
    if (!aliveRef.current) return
    setBusyId(null)
    if (!res) return
    toast?.({ title: t('landed.posted') })
    await load(statusFilterRef.current)
  }

  const voidCost = async (id: string) => {
    setBusyId(id)
    const res = await act(window.api.call('landedCosts:void', { id }))
    if (!aliveRef.current) return
    setBusyId(null)
    if (!res) return
    toast?.({ title: t('landed.voided') })
    await load(statusFilterRef.current)
  }

  const deleteCost = async (id: string) => {
    setBusyId(id)
    const res = await act(window.api.call('landedCosts:delete', { id }))
    if (!aliveRef.current) return
    setBusyId(null)
    if (!res) return
    toast?.({ title: t('landed.deleted') })
    await load(statusFilterRef.current)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="landed-costs-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('landed.intro')}</p>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>{t('landed.filter.status')}</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              className="h-8 rounded-md border border-input bg-card px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="landed-status-filter"
              aria-label={t('landed.filter.status')}
            >
              <option value="all">{t('landed.filter.all')}</option>
              <option value="draft">{t('landed.status.draft')}</option>
              <option value="posted">{t('landed.status.posted')}</option>
              <option value="void">{t('landed.status.void')}</option>
            </select>
          </label>
          <Button
            type="button"
            onClick={() => setDialog({ mode: 'create' })}
            data-testid="landed-new"
          >
            <Plus className="h-4 w-4" />
            {t('landed.new')}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('landed.col.target')}</th>
              <th className="px-3 py-2">{t('landed.col.date')}</th>
              <th className="px-3 py-2">{t('landed.col.method')}</th>
              <th className="px-3 py-2 text-right">{t('landed.col.total')}</th>
              <th className="px-3 py-2">{t('landed.col.allocations')}</th>
              <th className="px-3 py-2">{t('landed.col.status')}</th>
              <th className="px-3 py-2">{t('landed.col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {loading && rows.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-3 py-6 text-center text-muted-foreground"
                  data-testid="landed-loading"
                >
                  {t('landed.loading')}
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-3 py-6 text-center text-muted-foreground"
                  data-testid="landed-empty"
                >
                  {t('landed.empty')}
                </td>
              </tr>
            ) : (
              rows.map((lc) => (
                <tr key={lc.id} className="border-t align-top" data-testid={`landed-row-${lc.id}`}>
                  <td className="px-3 py-2">
                    <div className="font-medium">{lc.targetNumber ?? lc.targetId}</div>
                    <div className="text-xs text-muted-foreground">
                      {targetTypeLabel(t, lc.targetType)}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">{f.date(lc.issuedAtUtc)}</td>
                  <td className="px-3 py-2">{methodLabel(t, lc.method)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{f.money(lc.total)}</td>
                  <td className="px-3 py-2">
                    <ul className="flex flex-col gap-0.5">
                      {lc.lines.map((line) => (
                        <li
                          key={line.id}
                          className="text-xs tabular-nums"
                          data-testid={`landed-allocation-${lc.id}-${line.id}`}
                        >
                          <span className="font-mono text-muted-foreground">{line.sku}</span>{' '}
                          <span>{f.money(line.allocated)}</span>
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={lc.status} raw />
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1.5">
                      {lc.status === 'draft' && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busyId === lc.id}
                            onClick={() => setDialog({ mode: 'edit', cost: lc })}
                            data-testid={`landed-edit-${lc.id}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            {t('landed.action.edit')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busyId === lc.id}
                            onClick={() => void postCost(lc.id)}
                            data-testid={`landed-post-${lc.id}`}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {t('landed.action.post')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busyId === lc.id}
                            onClick={async () => {
                              if (await askDelete(lc.targetNumber ?? '')) await deleteCost(lc.id)
                            }}
                            data-testid={`landed-delete-${lc.id}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            {t('landed.action.delete')}
                          </Button>
                        </>
                      )}
                      {lc.status === 'posted' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busyId === lc.id}
                          onClick={async () => {
                            if (await askVoid(lc.targetNumber ?? '')) await voidCost(lc.id)
                          }}
                          data-testid={`landed-void-${lc.id}`}
                        >
                          <Undo2 className="h-3.5 w-3.5" />
                          {t('landed.action.void')}
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {dialog?.mode === 'create' && (
        <LandedCostDialog
          mode="create"
          prefill={dialog.prefill}
          onClose={() => setDialog(null)}
          onChanged={() => void load(statusFilterRef.current)}
        />
      )}
      {dialog?.mode === 'edit' && (
        <LandedCostDialog
          mode="edit"
          initial={dialog.cost}
          onClose={() => setDialog(null)}
          onChanged={() => void load(statusFilterRef.current)}
        />
      )}
    </div>
  )
}

export function LandedCostDialog(props: {
  mode: 'create' | 'edit'
  initial?: LandedCost | null | undefined
  prefill?: LandedCostPrefill | null | undefined
  onClose: () => void
  onChanged?: (() => void) | undefined
}) {
  const { mode, initial, prefill } = props
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const toast = useOptionalToast()?.toast ?? null
  const [saves, setSaves] = useState(0)
  const [savedId, setSavedId] = useState<string | null>(initial?.id ?? null)
  const [targetValue, setTargetValue] = useState(() => {
    if (initial) return targetValueOf(initial.targetType, initial.targetId)
    if (prefill) return targetValueOf(prefill.targetType, prefill.targetId)
    return ''
  })
  const [method, setMethod] = useState<LandedCost['method']>(initial?.method ?? 'qty')
  const [issuedDate, setIssuedDate] = useState(() =>
    initial ? toDateInput(initial.issuedAtUtc) : todayInput()
  )
  const [note, setNote] = useState(initial?.note ?? '')
  const [charges, setCharges] = useState<ChargeDraft[]>(() =>
    initial
      ? initial.charges.map((charge, index) =>
          charge.vendorBillLineId
            ? {
                key: `init-${index}`,
                kind: 'bill_line' as const,
                vendorBillLineId: charge.vendorBillLineId,
                description: charge.description,
                amount: charge.amount,
              }
            : {
                key: `init-${index}`,
                kind: 'manual' as const,
                description: charge.description,
                amount: charge.amount,
                accountCode: charge.accountCode,
              }
        )
      : []
  )
  const [preview, setPreview] = useState<LandedCost | null>(initial ?? null)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [targetOptions, setTargetOptions] = useState<ComboboxOption[]>([])
  const [serviceLines, setServiceLines] = useState<ServiceLineOption[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const nextChargeKey = useRef(1)
  const refsSeq = useRef(0)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  useEffect(() => {
    const seq = ++refsSeq.current
    void (async () => {
      const [recRes, billRes, accRes, itemRes] = await Promise.all([
        act(window.api.call('receipts:list', {})),
        act(window.api.listVendorBills({})),
        act(window.api.listAccounts({})),
        act(window.api.listInventoryItems({})),
      ])
      if (!aliveRef.current || seq !== refsSeq.current) return
      const receipts: ReceiptInfo[] = recRes?.receipts ?? []
      const bills: VendorBill[] = billRes?.vendorBills ?? []
      const itemList: InventoryItem[] = itemRes?.items ?? []
      setAccounts((accRes?.accounts ?? []).filter((account) => account.isActive))
      const receiptBillIds = new Set(
        receipts
          .filter((receipt) => receipt.status !== 'void' && receipt.billId)
          .map((receipt) => receipt.billId as string)
      )
      const options: ComboboxOption[] = [
        ...receipts
          .filter((receipt) => receipt.status === 'received')
          .map((receipt) => ({
            value: targetValueOf('goods_receipt', receipt.id),
            label: receipt.documentNumber ?? receipt.id,
            description: `${t('landed.targetType.goods_receipt')} · ${receipt.supplierName}`,
          })),
        ...bills
          .filter(
            (bill) =>
              (bill.status === 'posted' || bill.status === 'paid') && !receiptBillIds.has(bill.id)
          )
          .map((bill) => ({
            value: targetValueOf('vendor_bill', bill.id),
            label: bill.documentNumber ?? bill.id,
            description: `${t('landed.targetType.vendor_bill')} · ${
              bill.supplierName ?? bill.supplierId
            }`,
          })),
      ]
      setTargetOptions(options)
      const itemsById = new Map(itemList.map((item) => [item.id, item]))
      const chargeableBills = bills.filter(
        (bill) => bill.status === 'posted' || bill.status === 'paid'
      )
      const details = await Promise.all(
        chargeableBills.map(async (bill) => {
          const res = await act(window.api.getVendorBill({ id: bill.id }))
          return res ? { bill, lines: res.lines as VendorBillLine[] } : null
        })
      )
      if (!aliveRef.current || seq !== refsSeq.current) return
      const lines: ServiceLineOption[] = []
      for (const detail of details) {
        if (!detail) continue
        for (const line of detail.lines) {
          const item = itemsById.get(line.itemId)
          if (item?.itemType !== 'service') continue
          lines.push({
            vendorBillLineId: line.id,
            billNumber: detail.bill.documentNumber ?? detail.bill.id,
            description: item.name,
            amount: line.lineTotal,
          })
        }
      }
      setServiceLines(lines)
    })()
  }, [act, t])

  const targetPickerOptions = useMemo<ComboboxOption[]>(() => {
    if (!targetValue || targetOptions.some((o) => o.value === targetValue)) return targetOptions
    const parsed = parseTarget(targetValue)
    if (!parsed) return targetOptions
    return [
      {
        value: targetValue,
        label: initial?.targetNumber ?? parsed.targetId,
        description: t('landed.targetType.current'),
      },
      ...targetOptions,
    ]
  }, [initial?.targetNumber, t, targetOptions, targetValue])

  const accountOptions = useMemo<ComboboxOption[]>(() => {
    const options = accounts.map((account) => ({
      value: account.code,
      label: `${account.code} ${accountName(account.code, account.name)}`,
    }))
    for (const charge of charges) {
      if (charge.kind === 'manual' && charge.accountCode) {
        if (!options.some((option) => option.value === charge.accountCode)) {
          options.push({ value: charge.accountCode, label: charge.accountCode })
        }
      }
    }
    return options
  }, [accounts, charges])

  const serviceLineOptions = useMemo<ComboboxOption[]>(
    () =>
      serviceLines.map((line) => ({
        value: line.vendorBillLineId,
        label: `${line.billNumber} · ${line.description}`,
        description: f.money(line.amount),
        disabled: charges.some(
          (charge) =>
            charge.kind === 'bill_line' && charge.vendorBillLineId === line.vendorBillLineId
        ),
      })),
    [charges, f, serviceLines]
  )

  const addServiceLine = (lineId: string) => {
    const line = serviceLines.find((option) => option.vendorBillLineId === lineId)
    if (!line) return
    setCharges((prev) =>
      prev.some((charge) => charge.kind === 'bill_line' && charge.vendorBillLineId === lineId)
        ? prev
        : [
            ...prev,
            {
              key: `charge-${nextChargeKey.current++}`,
              kind: 'bill_line',
              vendorBillLineId: lineId,
              description: line.description,
              amount: line.amount,
            },
          ]
    )
    setFormError(null)
  }

  const addManualCharge = () => {
    setCharges((prev) => [
      ...prev,
      {
        key: `charge-${nextChargeKey.current++}`,
        kind: 'manual',
        description: '',
        amount: '',
        accountCode: '',
      },
    ])
    setFormError(null)
  }

  const removeCharge = (key: string) => {
    setCharges((prev) => prev.filter((charge) => charge.key !== key))
    setFormError(null)
  }

  const updateManual = (
    key: string,
    patch: Partial<{ description: string; amount: string; accountCode: string }>
  ) => {
    setCharges((prev) =>
      prev.map((charge) =>
        charge.key === key && charge.kind === 'manual' ? { ...charge, ...patch } : charge
      )
    )
    setFormError(null)
  }

  const validate = (): { ok: true; payload: LandedCostInput } | { ok: false; message: string } => {
    const parsed = parseTarget(targetValue)
    if (!parsed) return { ok: false, message: t('landed.error.targetRequired') }
    const issuedAtUtc = toEpoch(issuedDate)
    if (!Number.isFinite(issuedAtUtc) || issuedAtUtc < 0) {
      return { ok: false, message: t('landed.error.dateRequired') }
    }
    if (charges.length === 0) return { ok: false, message: t('landed.error.chargesRequired') }
    if (charges.length > 50) return { ok: false, message: t('landed.error.tooManyCharges') }
    const payloadCharges: ChargeInput[] = []
    for (const charge of charges) {
      if (charge.kind === 'bill_line') {
        if (!charge.vendorBillLineId) {
          return { ok: false, message: t('landed.error.chargeBillLine') }
        }
        payloadCharges.push({ vendorBillLineId: charge.vendorBillLineId })
        continue
      }
      const description = charge.description.trim()
      if (!description) return { ok: false, message: t('landed.error.chargeDescription') }
      if (description.length > 200) {
        return { ok: false, message: t('landed.error.chargeDescriptionLong') }
      }
      const amount = charge.amount.trim()
      if (!/^\d{1,15}(\.\d{1,10})?$/.test(amount) || !toDecimalSafe(amount).gt(0)) {
        return { ok: false, message: t('landed.error.chargeAmount') }
      }
      if (!/^\d{3,6}$/.test(charge.accountCode)) {
        return { ok: false, message: t('landed.error.chargeAccount') }
      }
      payloadCharges.push({ description, amount, accountCode: charge.accountCode })
    }
    const trimmedNote = note.trim()
    if (trimmedNote.length > 500) return { ok: false, message: t('landed.error.noteLong') }
    return {
      ok: true,
      payload: {
        issuedAtUtc,
        method,
        targetType: parsed.targetType,
        targetId: parsed.targetId,
        charges: payloadCharges,
        note: trimmedNote ? trimmedNote : null,
      },
    }
  }

  const save = async () => {
    const checked = validate()
    if (!checked.ok) {
      setFormError(checked.message)
      return
    }
    setFormError(null)
    setSaving(true)
    const updateId = savedId ?? initial?.id ?? null
    const res =
      updateId !== null
        ? await act(window.api.call('landedCosts:update', { ...checked.payload, id: updateId }))
        : await act(window.api.call('landedCosts:create', checked.payload))
    if (!aliveRef.current) return
    setSaving(false)
    if (!res) return
    setSavedId(res.landedCost.id)
    setSaves((n) => n + 1)
    setPreview(res.landedCost)
    toast?.({ title: t('landed.saved') })
    props.onChanged?.()
  }

  const editing = mode === 'edit' || savedId !== null
  const methodOptions = [
    { value: 'qty', label: t('landed.method.qty') },
    { value: 'value', label: t('landed.method.value') },
    { value: 'weight', label: t('landed.method.weight') },
  ] as const

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && props.onClose()}>
      <DialogContent formKey={saves} className="max-w-4xl" data-testid="landed-dialog">
        <DialogHeader>
          <DialogTitle>
            {mode === 'edit' ? t('landed.dialog.editTitle') : t('landed.dialog.createTitle')}
          </DialogTitle>
          <DialogDescription>{t('landed.dialog.description')}</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pr-1">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('landed.targetLabel')} required>
              {(p) => (
                <Combobox
                  {...p}
                  testId="landed-target-picker"
                  options={targetPickerOptions}
                  value={targetValue}
                  onChange={(value) => {
                    setTargetValue(value)
                    setFormError(null)
                  }}
                  placeholder={t('landed.targetPlaceholder')}
                  emptyText={t('landed.targetEmpty')}
                />
              )}
            </Field>
            <Field label={t('landed.issuedAt')} required>
              <Input
                type="date"
                value={issuedDate}
                onChange={(event) => {
                  setIssuedDate(event.target.value)
                  setFormError(null)
                }}
                data-testid="landed-issued-date"
              />
            </Field>
          </div>
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">{t('landed.method.label')}</legend>
            <div className="flex flex-wrap gap-4">
              {methodOptions.map((option) => (
                <label key={option.value} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="landed-method"
                    value={option.value}
                    checked={method === option.value}
                    onChange={() => {
                      setMethod(option.value)
                      setFormError(null)
                    }}
                    data-testid={`landed-method-${option.value}`}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <Field label={t('landed.note')}>
            <Input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={500}
              placeholder={t('landed.notePlaceholder')}
              data-testid="landed-note"
            />
          </Field>
          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t('landed.charges')}</h3>
              <div className="flex flex-wrap items-center gap-2">
                <Combobox
                  aria-label={t('landed.charge.pick')}
                  testId="landed-charge-line-picker"
                  options={serviceLineOptions}
                  value=""
                  onChange={(value) => {
                    if (value) addServiceLine(value)
                  }}
                  placeholder={t('landed.charge.pick')}
                  emptyText={t('landed.charge.noServiceLines')}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={addManualCharge}
                  data-testid="landed-add-manual-charge"
                >
                  <Plus className="h-4 w-4" />
                  {t('landed.charge.addManual')}
                </Button>
              </div>
            </div>
            {charges.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('landed.chargesEmpty')}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {charges.map((charge, index) => (
                  <li
                    key={charge.key}
                    className="rounded-md border p-3"
                    data-testid={`landed-charge-row-${index}`}
                  >
                    {charge.kind === 'bill_line' ? (
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-medium">{charge.description}</div>
                          <div className="text-xs text-muted-foreground">
                            {t('landed.charge.billLine')} · {f.money(charge.amount)}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => removeCharge(charge.key)}
                          data-testid={`landed-charge-remove-${index}`}
                          aria-label={t('landed.charge.remove')}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    ) : (
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem_minmax(0,14rem)_auto] sm:items-end">
                        <Field label={t('landed.charge.description')}>
                          <Input
                            value={charge.description}
                            onChange={(event) =>
                              updateManual(charge.key, { description: event.target.value })
                            }
                            maxLength={200}
                            data-testid={`landed-manual-description-${index}`}
                          />
                        </Field>
                        <Field label={t('landed.charge.amount')}>
                          <MoneyInput
                            value={charge.amount}
                            currency="base"
                            onChange={(value) => updateManual(charge.key, { amount: value })}
                            data-testid={`landed-manual-amount-${index}`}
                          />
                        </Field>
                        <Field label={t('landed.charge.account')}>
                          {(p) => (
                            <Combobox
                              {...p}
                              testId={`landed-manual-account-${index}`}
                              options={accountOptions}
                              value={charge.accountCode}
                              onChange={(value) => updateManual(charge.key, { accountCode: value })}
                              placeholder={t('landed.charge.accountPlaceholder')}
                            />
                          )}
                        </Field>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="text-destructive hover:text-destructive"
                          onClick={() => removeCharge(charge.key)}
                          data-testid={`landed-charge-remove-${index}`}
                          aria-label={t('landed.charge.remove')}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
          {preview && (
            <section className="flex flex-col gap-2" data-testid="landed-allocation-preview">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold">{t('landed.preview.title')}</h3>
                <span className="text-xs text-muted-foreground">
                  {t('landed.preview.total', { amount: f.money(preview.total) })}
                </span>
              </div>
              <div className="overflow-auto rounded-md border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/60 text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="px-2 py-1.5">{t('landed.preview.item')}</th>
                      <th className="px-2 py-1.5 text-right">{t('landed.preview.qty')}</th>
                      <th className="px-2 py-1.5 text-right">{t('landed.preview.lineValue')}</th>
                      <th className="px-2 py-1.5 text-right">{t('landed.preview.weight')}</th>
                      <th className="px-2 py-1.5 text-right">{t('landed.preview.allocated')}</th>
                      <th className="px-2 py-1.5 text-right">{t('landed.preview.capitalized')}</th>
                      <th className="px-2 py-1.5 text-right">{t('landed.preview.expensed')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.lines.map((line) => (
                      <tr
                        key={line.id}
                        className="border-t"
                        data-testid={`landed-preview-line-${line.id}`}
                      >
                        <td className="px-2 py-1.5">
                          <span className="font-mono text-xs text-muted-foreground">
                            {line.sku}
                          </span>{' '}
                          {line.itemName}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{f.qty(line.qty)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          {f.money(line.lineValue)}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          {f.qty(line.weight)}
                        </td>
                        <td
                          className="px-2 py-1.5 text-right font-medium tabular-nums"
                          data-testid={`landed-preview-allocated-${line.id}`}
                        >
                          {f.money(line.allocated)}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          {line.capitalized === null ? '-' : f.money(line.capitalized)}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          {line.expensed === null ? '-' : f.money(line.expensed)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          {formError && (
            <p role="alert" className="text-sm text-destructive" data-testid="landed-dialog-error">
              {formError}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={props.onClose}
            disabled={saving}
            data-testid="landed-dialog-close"
          >
            {t('landed.action.close')}
          </Button>
          <Button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            data-testid="landed-dialog-save"
          >
            {saving
              ? t('landed.dialog.saving')
              : editing
                ? t('landed.dialog.saveChanges')
                : t('landed.dialog.saveDraft')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
