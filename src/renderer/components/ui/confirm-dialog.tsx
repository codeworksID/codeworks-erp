/**
 * ConfirmDialog — the standard "are you sure?" modal (Radix Dialog).
 *
 * Controlled: the parent owns `open`. `onConfirm` may return a promise;
 * while it is pending both buttons are disabled (pass `busy` to drive
 * that yourself). The dialog does NOT close itself on confirm — the
 * parent closes it (usually in `onConfirm`), so a failed action can keep
 * it open and show an error.
 *
 * Labels default to the translated "Konfirmasi" / "Batal".
 *
 * @example
 * <ConfirmDialog
 *   open={open}
 *   onOpenChange={setOpen}
 *   title={voidTitle}
 *   description={voidBody}
 *   variant="destructive"
 *   confirmLabel={voidLabel}
 *   onConfirm={async () => { await voidInvoice(); setOpen(false) }}
 * />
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
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { type ReactNode, useState } from 'react'

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  /** Extra body content (e.g. a reason textarea) rendered under the description. */
  children?: ReactNode
  confirmLabel?: ReactNode
  cancelLabel?: ReactNode
  /** "destructive" paints the confirm button red (delete / void / discard). */
  variant?: 'default' | 'destructive'
  onConfirm: () => void | Promise<void>
  /** Called when the user cancels (button, Escape or overlay click). */
  onCancel?: () => void
  /** Force the pending state (disables both buttons). */
  busy?: boolean
  /** Disable only the confirm button (e.g. a required reason is empty). */
  confirmDisabled?: boolean
  /** data-testid root; buttons get `${testId}-confirm` / `${testId}-cancel`. */
  testId?: string
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel,
  cancelLabel,
  variant = 'default',
  onConfirm,
  onCancel,
  busy,
  confirmDisabled,
  testId = 'confirm-dialog',
}: ConfirmDialogProps) {
  const t = useOptionalT()
  const [pending, setPending] = useState(false)
  const isBusy = busy === true || pending

  const handleConfirm = async () => {
    const result = onConfirm()
    if (result && typeof (result as Promise<void>).then === 'function') {
      setPending(true)
      try {
        await result
      } finally {
        setPending(false)
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && isBusy) return
        if (!next) onCancel?.()
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-md" data-testid={testId}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description !== undefined && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            disabled={isBusy}
            onClick={() => {
              onCancel?.()
              onOpenChange(false)
            }}
            data-testid={`${testId}-cancel`}
          >
            {cancelLabel ?? t('common.cancel')}
          </Button>
          <Button
            variant={variant === 'destructive' ? 'destructive' : 'default'}
            loading={isBusy}
            disabled={confirmDisabled === true}
            onClick={() => void handleConfirm()}
            data-testid={`${testId}-confirm`}
          >
            {confirmLabel ?? t('ui.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
