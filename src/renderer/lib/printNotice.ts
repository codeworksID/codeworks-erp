/**
 * After a print opened as a PDF in the system's PDF app (Windows / Linux),
 * tell the user where it went. Print sites call `notifyPrintResult(res)`;
 * one listener in the app shell shows the toast, so every print button
 * behaves the same without each one owning the message.
 */
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useEffect } from 'react'

export const PRINT_OPENED_EVENT = 'erp:print-opened-externally'

export function notifyPrintResult(res: {
  ok: boolean
  openedExternally?: boolean | undefined
}): void {
  if (res.ok && res.openedExternally && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(PRINT_OPENED_EVENT))
  }
}

/** Mount once (app shell): shows "Opened in your PDF viewer — print from there". */
export function usePrintOpenedNotice(): void {
  const t = useT()
  const toast = useOptionalToast()?.toast
  useEffect(() => {
    const onOpened = () =>
      toast?.({ title: t('ui.print.openedTitle'), description: t('ui.print.openedBody') })
    window.addEventListener(PRINT_OPENED_EVENT, onOpened)
    return () => window.removeEventListener(PRINT_OPENED_EVENT, onOpened)
  }, [t, toast])
}
