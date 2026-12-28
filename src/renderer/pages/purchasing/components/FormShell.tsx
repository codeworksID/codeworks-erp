/**
 * FormShell — full-page document form frame used by PoForm and BillForm:
 * a real <form> (Enter submits), Ctrl+S, a header with Back, title, the
 * (preview) document number and the actions (Batal · Simpan & Baru ·
 * Simpan), the reason Save is blocked, and a "discard changes?" confirm
 * when leaving a dirty form via Back/Cancel.
 *
 * Submits coming from nested dialogs (inline-create supplier/item render in
 * portals, whose submit events still bubble through the React tree) are
 * ignored: only the shell's own <form> triggers `onSubmit`.
 */
import { useSaveShortcut } from '@renderer/components/documents'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ArrowLeft, Save } from 'lucide-react'
import { type FormEvent, type ReactNode, useRef, useState } from 'react'

export interface FormShellProps {
  title: string
  description?: string | undefined
  /** Number badge (next-number preview or the document number). */
  numberBadge?: string | null | undefined
  dirty: boolean
  busy: boolean
  /** First reason Save is blocked (shown next to the buttons); null = can save. */
  blockReason: string | null
  /** Save; `andNew` = "Simpan & Baru". */
  onSubmit: (andNew: boolean) => void
  onCancel: () => void
  /** Show "Simpan & Baru" (create mode). */
  allowSaveAndNew?: boolean | undefined
  /** Prefix for test ids: `${p}-save`, `${p}-save-new`, `${p}-cancel`, `${p}-why`. */
  testIdPrefix: string
  saveTestId?: string | undefined
  children: ReactNode
}

export function FormShell({
  title,
  description,
  numberBadge,
  dirty,
  busy,
  blockReason,
  onSubmit,
  onCancel,
  allowSaveAndNew,
  testIdPrefix: p,
  saveTestId,
  children,
}: FormShellProps) {
  const t = useT()
  const formRef = useRef<HTMLFormElement>(null)
  const andNewRef = useRef(false)
  const [confirmLeave, setConfirmLeave] = useState(false)

  useSaveShortcut(
    () => {
      andNewRef.current = false
      formRef.current?.requestSubmit()
    },
    !busy && blockReason === null
  )

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (e.target !== e.currentTarget || blockReason !== null || busy) return
    const andNew = andNewRef.current
    andNewRef.current = false
    onSubmit(andNew)
  }

  const leave = () => {
    if (dirty && !busy) setConfirmLeave(true)
    else onCancel()
  }

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      noValidate
      className="flex h-full min-h-0 flex-col"
      data-testid={`${p}-form`}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <Button type="button" variant="outline" size="sm" onClick={leave} className="gap-1.5">
            <ArrowLeft className="h-4 w-4" />
            {t('common.back')}
          </Button>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
              <Badge
                variant="outline"
                className="font-mono text-xs text-primary border-primary/30 bg-primary/5"
                data-testid={`${p}-number`}
              >
                {numberBadge ?? t('purchasing.autoNumber')}
              </Badge>
            </div>
            {description && <p className="text-sm text-muted-foreground">{description}</p>}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {blockReason && (
            <span className="text-xs text-muted-foreground" data-testid={`${p}-why`}>
              {blockReason}
            </span>
          )}
          <Button type="button" variant="outline" onClick={leave} data-testid={`${p}-cancel`}>
            {t('common.cancel')}
          </Button>
          {allowSaveAndNew && (
            <Button
              type="submit"
              variant="outline"
              disabled={busy || blockReason !== null}
              onClick={() => {
                andNewRef.current = true
              }}
              data-testid={`${p}-save-new`}
            >
              {t('purchasing.form.saveAndNew')}
            </Button>
          )}
          <Button
            type="submit"
            disabled={busy || blockReason !== null}
            onClick={() => {
              andNewRef.current = false
            }}
            title={blockReason ?? t('purchasing.form.saveHint')}
            className="gap-1.5"
            data-testid={saveTestId ?? `${p}-save`}
          >
            <Save className="h-4 w-4" />
            {busy ? t('common.saving') : t('common.save')}
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{children}</div>
      <ConfirmDialog
        open={confirmLeave}
        onOpenChange={setConfirmLeave}
        title={t('purchasing.form.discardTitle')}
        description={t('purchasing.form.discardDesc')}
        confirmLabel={t('purchasing.form.discard')}
        cancelLabel={t('purchasing.form.keepEditing')}
        variant="destructive"
        onConfirm={() => {
          setConfirmLeave(false)
          onCancel()
        }}
        testId={`${p}-discard`}
      />
    </form>
  )
}
