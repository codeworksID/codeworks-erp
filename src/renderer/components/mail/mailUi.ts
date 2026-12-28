/** Shared state and messages of the email screens. */

import type { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { useEffect, useState } from 'react'

type T = ReturnType<typeof useT>

/** Fired after an attempt was logged, so an open email history reloads. */
export const MAIL_LOGGED_EVENT = 'erp:mail-logged'

export type MailReadiness = 'loading' | 'ready' | 'off' | 'unset'

/** Whether this company can send email right now. */
export function useMailReadiness(): MailReadiness {
  const [state, setState] = useState<MailReadiness>('loading')
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const res = await window.api.call('mail:status', {})
      if (cancelled || !res?.ok) return
      setState(!res.configured ? 'unset' : res.enabled ? 'ready' : 'off')
    })().catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])
  return state
}

/** Translated refusal; adds the "may still arrive" advice after a timeout. */
export function mailRefusal(t: T, res: { code: string; message: string }): string {
  const key = `mail.err.${res.code}`
  const at = res.message.indexOf(': ')
  const text = t(key, { detail: at < 0 ? '' : res.message.slice(at + 2) })
  const base = text === key ? plainError(res) : text
  return res.message.includes('timeout:') ? `${base} ${t('mail.err.timeout')}` : base
}
