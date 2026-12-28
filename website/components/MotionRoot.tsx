'use client'

import { useEffect } from 'react'

/**
 * Feeds scroll state to CSS, once per frame:
 * - `--sy` on <html>: scroll offset in px (unitless), drives the hero ink.
 * - `data-motion` on <html>: set only when motion is allowed, so the scroll-linked style never applies otherwise.
 * - `data-scrolled` on <html>: the header firms up once the page moves.
 */
export function MotionRoot() {
  useEffect(() => {
    const root = document.documentElement
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0

    const apply = () => {
      frame = 0
      const y = window.scrollY
      root.toggleAttribute('data-scrolled', y > 8)
      if (!reduce.matches) root.style.setProperty('--sy', String(Math.round(y)))
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(apply)
    }
    const onMotionPref = () => {
      root.toggleAttribute('data-motion', !reduce.matches)
      if (reduce.matches) root.style.removeProperty('--sy')
      apply()
    }

    onMotionPref()
    window.addEventListener('scroll', onScroll, { passive: true })
    reduce.addEventListener('change', onMotionPref)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onScroll)
      reduce.removeEventListener('change', onMotionPref)
    }
  }, [])
  return null
}
