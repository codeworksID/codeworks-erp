/**
 * AttachmentsPanel — "Lampiran" card for any entity, backed by the
 * attachments:* channels. Main opens the native file picker on add (the
 * renderer never sends a path) and the OS viewer on open.
 *
 * Errors: ATTACHMENT_CANCELLED is silent; TOO_LARGE / TYPE_NOT_ALLOWED /
 * FORBIDDEN get translated toasts; anything else shows the server message.
 *
 * @example
 * <AttachmentsPanel entity="sales_invoice" entityId={invoice.id} />
 */

import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { separators, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import type { Attachment, AttachmentEntity } from '@shared/ipc'
import { ExternalLink, Paperclip, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

export interface AttachmentsPanelProps {
  entity: AttachmentEntity
  entityId: string
  /** Hide add/delete (e.g. void documents). */
  readOnly?: boolean | undefined
  className?: string | undefined
  testId?: string | undefined
}

/** "12,5 KB" style size. */
export function formatBytes(bytes: number, locale: string = 'id'): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let v = bytes
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u += 1
  }
  const text = u === 0 ? String(Math.round(v)) : v.toFixed(1)
  return `${text.replace('.', separators(locale).decimal)} ${units[u]}`
}

export function AttachmentsPanel({
  entity,
  entityId,
  readOnly,
  className,
  testId = 'attachments',
}: AttachmentsPanelProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const [items, setItems] = useState<Attachment[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [confirmId, setConfirmId] = useState<string | null>(null)

  const errorText = useCallback(
    (res: { code?: string; message?: string }) => {
      switch (res.code) {
        case 'ATTACHMENT_TOO_LARGE':
          return t('documents.attachments.tooLarge')
        case 'ATTACHMENT_TYPE_NOT_ALLOWED':
          return t('documents.attachments.typeNotAllowed')
        case 'ATTACHMENT_FORBIDDEN':
          return t('documents.attachments.forbidden')
        default:
          return plainError(res.message ?? res.code ?? '')
      }
    },
    [t]
  )

  const load = useCallback(async () => {
    if (!window.api?.listAttachments) {
      setLoading(false)
      return
    }
    try {
      const res = await window.api.listAttachments({ entity, entityId })
      if (!res.ok) {
        toast?.({
          title: t('documents.attachments.loadFailed'),
          description: errorText(res),
          variant: 'destructive',
        })
        return
      }
      setItems(res.attachments)
    } catch (err) {
      toast?.({
        title: t('documents.attachments.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setLoading(false)
    }
  }, [entity, entityId, errorText, t, toast])

  useEffect(() => {
    void load()
  }, [load])

  const add = async () => {
    setBusy(true)
    try {
      const res = await window.api.addAttachment({ entity, entityId })
      if (!res.ok) {
        if (res.code !== 'ATTACHMENT_CANCELLED') {
          toast?.({
            title: t('documents.attachments.addFailed'),
            description: errorText(res),
            variant: 'destructive',
          })
        }
        return
      }
      toast?.({ title: t('documents.attachments.added', { name: res.attachment.fileName }) })
      await load()
    } catch (err) {
      toast?.({
        title: t('documents.attachments.addFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(false)
    }
  }

  const open = async (id: string) => {
    try {
      const res = await window.api.openAttachment({ id })
      if (!res.ok) {
        toast?.({
          title: t('documents.attachments.openFailed'),
          description: errorText(res),
          variant: 'destructive',
        })
      }
    } catch (err) {
      toast?.({
        title: t('documents.attachments.openFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }

  const remove = async (id: string) => {
    try {
      const res = await window.api.deleteAttachment({ id })
      if (!res.ok) {
        toast?.({
          title: t('documents.attachments.deleteFailed'),
          description: errorText(res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('documents.attachments.deleted') })
      setConfirmId(null)
      await load()
    } catch (err) {
      toast?.({
        title: t('documents.attachments.deleteFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }

  return (
    <Card className={cn('flex flex-col gap-3 p-4', className)} data-testid={testId}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Paperclip className="h-4 w-4 text-muted-foreground" />
          {t('documents.attachments.title')}
          {items.length > 0 && (
            <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground">
              {items.length}
            </span>
          )}
        </h3>
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1"
            disabled={busy}
            onClick={() => void add()}
            data-testid={`${testId}-add`}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('documents.attachments.add')}
          </Button>
        )}
      </div>
      {loading ? (
        <p className="text-sm text-muted-foreground">
          <LoadingText />
        </p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid={`${testId}-empty`}>
          {t('documents.attachments.empty')}
        </p>
      ) : (
        <ul className="flex flex-col divide-y">
          {items.map((a) => (
            <li
              key={a.id}
              className="flex items-center justify-between gap-2 py-1.5"
              data-testid={`${testId}-item-${a.id}`}
            >
              <button
                type="button"
                onClick={() => void open(a.id)}
                className="flex min-w-0 flex-col text-left hover:underline"
                title={t('documents.attachments.open')}
                data-testid={`${testId}-open-${a.id}`}
              >
                <span className="truncate text-sm">{a.fileName}</span>
                <span className="text-xs text-muted-foreground">
                  {formatBytes(a.sizeBytes, f.locale)} · {f.date(a.createdAt)}
                </span>
              </button>
              <div className="flex shrink-0 items-center">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7"
                  onClick={() => void open(a.id)}
                  aria-label={t('documents.attachments.open')}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </Button>
                {!readOnly && (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-muted-foreground hover:text-destructive"
                    onClick={() => setConfirmId(a.id)}
                    aria-label={t('documents.attachments.delete')}
                    data-testid={`${testId}-delete-${a.id}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={confirmId !== null}
        onOpenChange={(o) => !o && setConfirmId(null)}
        title={t('documents.attachments.confirmDeleteTitle')}
        description={t('documents.attachments.confirmDelete')}
        confirmLabel={t('documents.attachments.delete')}
        variant="destructive"
        testId={`${testId}-delete-confirm`}
        onConfirm={async () => {
          if (confirmId) await remove(confirmId)
        }}
      />
    </Card>
  )
}
