/**
 * useSaveShortcut — Ctrl+S / ⌘S calls `onSave` (and suppresses the browser
 * "save page" default) while `enabled`. The latest callback is always used.
 *
 * @example
 * useSaveShortcut(() => formRef.current?.requestSubmit(), !busy)
 */
import { useEffect, useRef } from 'react'

export function useSaveShortcut(onSave: () => void, enabled = true): void {
  const ref = useRef(onSave)
  ref.current = onSave
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        ref.current()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [enabled])
}
