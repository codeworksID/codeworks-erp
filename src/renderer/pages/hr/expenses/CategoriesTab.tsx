/** What can be claimed and which expense account it is booked to (admins). */

import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import type { ExpenseCategory } from '@shared/ipc-modules/expenses'
import { Pencil, Plus, Tags } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useHrData, useHrForm } from '../kit'

export function CategoriesTab() {
  const t = useT()
  const { data, error, loading, reload } = useHrData(
    useCallback(() => window.api.call('expenses:listCategories', { includeInactive: true }), [])
  )
  const [open, setOpen] = useState<{ category: ExpenseCategory | null } | null>(null)
  const categories = data?.categories ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="expense-categories">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('hr.category.body')}</p>
        <Button size="sm" onClick={() => setOpen({ category: null })} data-testid="category-new">
          <Plus className="size-4" aria-hidden />
          {t('hr.category.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="categories-error" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('hr.category.name')}</TableHead>
                <TableHead>{t('hr.category.account')}</TableHead>
                <TableHead className="w-16" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {categories.map((c) => (
                <TableRow key={c.id}>
                  <TableCell>
                    {c.name}{' '}
                    {!c.isActive && <Badge variant="outline">{t('hr.category.inactive')}</Badge>}
                  </TableCell>
                  <TableCell>
                    <span className="font-mono text-xs">{c.accountCode}</span>{' '}
                    {accountName(c.accountCode, c.accountName)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8"
                      aria-label={t('common.edit')}
                      onClick={() => setOpen({ category: c })}
                      data-testid={`category-edit-${c.id}`}
                    >
                      <Pencil className="size-4" aria-hidden />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!loading && categories.length === 0 && (
                <TableEmptyRow
                  colSpan={3}
                  icon={Tags}
                  title={t('hr.category.empty')}
                  hint={t('hr.category.emptyBody')}
                />
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {open && (
        <CategoryDialog
          category={open.category}
          onClose={() => setOpen(null)}
          onSaved={() => {
            setOpen(null)
            void reload()
          }}
        />
      )}
    </div>
  )
}

function CategoryDialog({
  category,
  onClose,
  onSaved,
}: {
  category: ExpenseCategory | null
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const form = useHrForm()
  const { data, error } = useHrData(useCallback(() => window.api.listAccounts({}), []))
  const [name, setName] = useState(category?.name ?? '')
  const [accountCode, setAccountCode] = useState(category?.accountCode ?? '')
  const [isActive, setIsActive] = useState(category?.isActive ?? true)
  const accounts = (data?.accounts ?? [])
    .filter((a) => a.type === 'expense' && (a.isActive || a.code === category?.accountCode))
    .map((a) => ({ value: a.code, label: `${a.code} · ${accountName(a.code, a.name)}` }))

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t(category ? 'hr.category.edit' : 'hr.category.new')}
      description={t('hr.category.dialogBody')}
      confirmLabel={t('common.save')}
      confirmDisabled={name.trim() === '' || accountCode === ''}
      onConfirm={async () => {
        const saved = await form.submit(() =>
          window.api.call('expenses:saveCategory', {
            ...(category ? { id: category.id } : {}),
            name,
            accountCode,
            isActive,
          })
        )
        if (saved) onSaved()
      }}
      testId="category-dialog"
    >
      <Field label={t('hr.category.name')} required>
        <Input
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          data-testid="category-name"
        />
      </Field>
      <Field label={t('hr.category.account')} required error={error}>
        {(p) => (
          <Combobox
            {...p}
            options={accounts}
            value={accountCode}
            onChange={setAccountCode}
            testId="category-account"
          />
        )}
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={isActive}
          onChange={(e) => setIsActive(e.target.checked)}
        />
        {t('hr.category.active')}
      </label>
      {form.error && <ErrorNotice message={form.error} testId="category-dialog-error" />}
    </ConfirmDialog>
  )
}
