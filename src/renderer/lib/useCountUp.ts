/**
 * Runs a money figure from its last value to the new one, so a change in the
 * period is seen as a change. With an `id` the last value outlives the screen:
 * coming back to it shows the figure at rest. The exact decimal string is always the last
 * frame. Without motion (reduced motion, or no matchMedia, as in tests) the
 * exact value is returned at once.
 */
import { toDecimalSafe } from '@renderer/lib/format'
import { useEffect, useRef, useState } from 'react'

const DURATION_MS = 700

export function motionAllowed(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

/** Last settled value per figure, for this session. */
const settled = new Map<string, string>()

export function useCountUp(value: string, id?: string): string {
  const [first] = useState(() => (id === undefined ? undefined : settled.get(id)) ?? '0')
  const [shown, setShown] = useState(() => (motionAllowed() ? first : value))
  const from = useRef(first)

  useEffect(() => {
    if (id !== undefined) settled.set(id, value)
    if (!motionAllowed() || document.hidden || from.current === value) {
      from.current = value
      setShown(value)
      return
    }
    const start = toDecimalSafe(from.current)
    const change = toDecimalSafe(value).minus(start)
    let frame = 0
    let began = 0
    const tick = (now: number) => {
      if (began === 0) began = now
      const p = Math.min(1, (now - began) / DURATION_MS)
      if (p === 1) {
        from.current = value
        setShown(value)
        return
      }
      const eased = 1 - (1 - p) ** 4
      // Whole units only: running cents are noise.
      const next = start.plus(change.mul(eased)).toFixed(0)
      from.current = next
      setShown(next)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [value, id])

  return shown
}
