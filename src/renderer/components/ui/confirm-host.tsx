/**
 * confirmAction — ask before something that can't be taken back, from any
 * handler: `if (!(await confirmAction({ title, body, confirm }))) return`.
 *
 * ConfirmHost (mounted once in App) shows the question. Without a host the
 * browser's own question is used.
 */
import { activeT } from '@renderer/i18n/active'
import { useEffect, useState } from 'react'
import { ConfirmDialog } from './confirm-dialog'

export interface ConfirmRequest {
  title: string
  body?: string | undefined
  /** The button that goes ahead: name the action ("Delete"). */
  confirm: string
  cancel?: string | undefined
  /** Red ('destructive') unless the action loses nothing. */
  variant?: 'default' | 'destructive' | undefined
}

type Pending = ConfirmRequest & { resolve: (yes: boolean) => void }

let show: ((pending: Pending) => void) | null = null

export function hasConfirmHost(): boolean {
  return show !== null
}

export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  const host = show
  if (!host) {
    return Promise.resolve(window.confirm([request.title, request.body].filter(Boolean).join('\n')))
  }
  return new Promise((resolve) => host({ ...request, resolve }))
}

const text = (key: string, vars?: Record<string, string>) => activeT()?.(key, vars) ?? key

/** Ask before deleting `name`. */
export function askDelete(name: string, body?: string): Promise<boolean> {
  return confirmAction({
    title: text('confirm.deleteTitle', { name }),
    body: body ?? text('confirm.deleteBody'),
    confirm: text('common.delete'),
  })
}

/** Ask before voiding `name`, a record that is already in the books. */
export function askVoid(name: string, body?: string): Promise<boolean> {
  return confirmAction({
    title: text('confirm.voidTitle', { name }),
    body: body ?? text('confirm.voidBody'),
    confirm: text('payroll.void'),
  })
}

export function ConfirmHost() {
  const [pending, setPending] = useState<Pending | null>(null)

  useEffect(() => {
    show = (next) =>
      setPending((current) => {
        current?.resolve(false)
        return next
      })
    return () => {
      show = null
    }
  }, [])

  const answer = (yes: boolean) => {
    pending?.resolve(yes)
    setPending(null)
  }

  if (!pending) return null
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && answer(false)}
      title={pending.title}
      description={pending.body}
      variant={pending.variant ?? 'destructive'}
      confirmLabel={pending.confirm}
      cancelLabel={pending.cancel}
      onConfirm={() => answer(true)}
      testId="confirm-action"
    />
  )
}
