/**
 * Loading and saving through module channels, with refusals shown in the
 * user's language. A page passes its key prefix (`crm`, `hr`): the message
 * `customer_required: d1` with code `CRM_INVALID_INPUT` looks up
 * `crm.err.customer_required`, then `crm.err.CRM_INVALID_INPUT`, then shows
 * the raw message. Text after the colon is offered to it as `{detail}`.
 */

import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { useCallback, useEffect, useRef, useState } from 'react'

type T = (key: string, vars?: Record<string, string | number>) => string

export type ApiResult = { ok: true } | { ok: false; code?: string; message: string }
type OkOf<R extends ApiResult> = Extract<R, { ok: true }>

export function refusalMessage(
  t: T,
  prefix: string,
  res: { code?: string | undefined; message: string }
): string {
  const [reason = '', ...rest] = res.message.split(':')
  const detail = rest.join(':').trim()
  for (const name of [reason.trim(), res.code]) {
    if (!name) continue
    const key = `${prefix}.err.${name}`
    const text = t(key, { detail })
    if (text !== key) return text
  }
  return plainError(res)
}

const thrownMessage = (err: unknown) => plainError(err)

/** The answer, or the text to show when the call was refused or threw. */
async function settle<R extends ApiResult>(
  t: T,
  prefix: string,
  request: () => Promise<R>
): Promise<{ data: OkOf<R>; error: null } | { data: null; error: string }> {
  try {
    const res = await request()
    if (res.ok) return { data: res as OkOf<R>, error: null }
    return { data: null, error: refusalMessage(t, prefix, res) }
  } catch (err) {
    return { data: null, error: thrownMessage(err) }
  }
}

/** Run a call; a refusal becomes a toast and null. */
export function useModuleAct(prefix: string) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  return useCallback(
    async <R extends ApiResult>(request: () => Promise<R>): Promise<OkOf<R> | null> => {
      const { data, error } = await settle(t, prefix, request)
      if (error !== null) {
        toast?.({ title: t(`${prefix}.failed`), description: error, variant: 'destructive' })
      }
      return data
    },
    [prefix, t, toast]
  )
}

/** The calls of a dialog: a refusal stays on screen as `error`. */
export function useModuleForm(prefix: string) {
  const t = useT()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = useCallback(
    async <R extends ApiResult>(request: () => Promise<R>): Promise<OkOf<R> | null> => {
      setSaving(true)
      const answer = await settle(t, prefix, request)
      setError(answer.error)
      setSaving(false)
      return answer.data
    },
    [prefix, t]
  )
  return { saving, error, submit }
}

/**
 * Load on mount and whenever `request` changes (memoize it). An answer to
 * an older request is dropped, so fast filter changes never show old rows.
 */
export function useModuleData<R extends ApiResult>(
  prefix: string,
  request: () => Promise<R>
): { data: OkOf<R> | null; error: string | null; loading: boolean; reload: () => Promise<void> } {
  const t = useT()
  const [data, setData] = useState<OkOf<R> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const seq = useRef(0)

  const reload = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    const answer = await settle(t, prefix, request)
    if (mine !== seq.current) return
    setData(answer.data)
    setError(answer.error)
    setLoading(false)
  }, [prefix, request, t])

  useEffect(() => {
    void reload()
    return () => {
      seq.current += 1
    }
  }, [reload])

  return { data, error, loading, reload }
}
