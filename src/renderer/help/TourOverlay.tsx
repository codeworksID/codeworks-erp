/**
 * TourOverlay — spotlight walkthrough. Dims the app, cuts a highlighted
 * hole around the step's target (`[data-testid=…]`) and shows a card next
 * to it with Back / Next / Skip. Steps whose target is missing or hidden
 * when the tour starts are dropped, so a tour never points at nothing.
 *
 * Keys: → / Enter next, ← back, Esc closes.
 */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { TourStep } from './types'

const CARD_WIDTH = 340
const GAP = 14
const PAD = 6
/** Wait up to ~600 ms for late targets (async cards) before skipping them. */
const SETTLE_TRIES = 6
const SETTLE_INTERVAL_MS = 100

interface Box {
  top: number
  left: number
  width: number
  height: number
}

function findTarget(step: TourStep | undefined): HTMLElement | null {
  if (!step?.target) return null
  const id =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(step.target)
      : step.target.replace(/["\\]/g, '\\$&')
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
}

function isVisible(el: HTMLElement | null): boolean {
  if (!el) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0
}

/** Steps that can be shown right now (centered steps always can). */
export function visibleSteps(steps: readonly TourStep[]): TourStep[] {
  return steps.filter((s) => !s.target || isVisible(findTarget(s)))
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (a === null || b === null) return a === b
  return a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height
}

/** Card position: right of the target, else below, left, above; clamped to the viewport. */
function placeCard(box: Box | null, cardHeight: number): { top: number; left: number } {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const clampTop = (v: number) => Math.max(12, Math.min(v, vh - cardHeight - 12))
  const clampLeft = (v: number) => Math.max(12, Math.min(v, vw - CARD_WIDTH - 12))
  if (!box) return { top: clampTop((vh - cardHeight) / 2), left: clampLeft((vw - CARD_WIDTH) / 2) }
  const right = box.left + box.width + PAD + GAP
  if (right + CARD_WIDTH <= vw - 12) return { top: clampTop(box.top - PAD), left: right }
  const below = box.top + box.height + PAD + GAP
  if (below + cardHeight <= vh - 12) return { top: below, left: clampLeft(box.left - PAD) }
  const left = box.left - PAD - GAP - CARD_WIDTH
  if (left >= 12) return { top: clampTop(box.top - PAD), left }
  return { top: clampTop(box.top - PAD - GAP - cardHeight), left: clampLeft(box.left - PAD) }
}

export function TourOverlay({
  steps: inputSteps,
  onClose,
}: {
  steps: readonly TourStep[]
  /** `completed` is true when the user reached the end (Finish). */
  onClose: (completed: boolean) => void
}) {
  const t = useT()
  // Resolved after mount: the page (and async parts like the checklist
  // card) may still be rendering when the tour starts, so wait briefly
  // for every target before dropping the missing ones.
  const [steps, setSteps] = useState<TourStep[] | null>(null)
  const [index, setIndex] = useState(0)
  const [box, setBox] = useState<Box | null>(null)
  const [cardHeight, setCardHeight] = useState(180)
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null)
  const step = steps?.[index]
  const isLast = steps !== null && index === steps.length - 1

  useEffect(() => {
    const wanted = inputSteps.filter((s) => s.target).length
    let tries = 0
    let timer = 0
    const resolve = () => {
      const visible = visibleSteps(inputSteps)
      const found = visible.filter((s) => s.target).length
      if (found === wanted || tries >= SETTLE_TRIES) setSteps(visible)
      else {
        tries++
        timer = window.setTimeout(resolve, SETTLE_INTERVAL_MS)
      }
    }
    resolve()
    return () => window.clearTimeout(timer)
  }, [inputSteps])

  useEffect(() => {
    if (steps !== null && steps.length === 0) onClose(false)
  }, [steps, onClose])

  // Follow the target every frame (layout shifts, scrolling, resizes).
  useLayoutEffect(() => {
    const el = findTarget(step)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    let raf = 0
    const tick = () => {
      const r = el?.getBoundingClientRect()
      const next = r ? { top: r.top, left: r.left, width: r.width, height: r.height } : null
      setBox((prev) => (sameBox(prev, next) ? prev : next))
      raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [step])

  useLayoutEffect(() => {
    if (cardEl) setCardHeight(cardEl.offsetHeight)
  })

  const next = useCallback(() => {
    if (isLast) onClose(true)
    else setIndex((i) => i + 1)
  }, [isLast, onClose])
  const prev = useCallback(() => setIndex((i) => Math.max(0, i - 1)), [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose(false)
      } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
        e.preventDefault()
        next()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        prev()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [next, prev, onClose])

  useEffect(() => {
    cardEl?.focus()
  }, [cardEl])

  if (!steps || !step) return null
  const pos = placeCard(box, cardHeight)

  return createPortal(
    <div className="fixed inset-0 z-[100]" data-testid="tour-overlay">
      {/* Click-catcher: the app stays inert during the tour. */}
      <div className={box ? 'absolute inset-0' : 'absolute inset-0 bg-slate-950/60'} />
      {box && (
        <div
          className="pointer-events-none absolute rounded-lg ring-2 ring-primary transition-all duration-200 ease-out"
          style={{
            top: box.top - PAD,
            left: box.left - PAD,
            width: box.width + PAD * 2,
            height: box.height + PAD * 2,
            boxShadow: '0 0 0 9999px rgba(2, 6, 23, 0.6)',
          }}
          data-testid="tour-spotlight"
        />
      )}
      <div
        ref={setCardEl}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        tabIndex={-1}
        className="absolute rounded-xl border bg-card p-4 text-card-foreground shadow-2xl outline-none transition-[top,left] duration-200 ease-out"
        style={{ top: pos.top, left: pos.left, width: CARD_WIDTH }}
        data-testid="tour-card"
      >
        <div className="mb-1 flex items-start justify-between gap-3">
          <p className="text-[0.6875rem] font-medium text-primary">
            {t('help.tour.stepOf', { current: index + 1, total: steps.length })}
          </p>
          <button
            type="button"
            onClick={() => onClose(false)}
            className="-mr-1 -mt-1 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t('help.tour.skip')}
            data-testid="tour-close"
          >
            <X className="size-4" />
          </button>
        </div>
        <h2 id="tour-title" className="text-base font-semibold" data-testid="tour-title">
          {t(step.titleKey)}
        </h2>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{t(step.bodyKey)}</p>
        <div className="mt-4 flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onClose(false)}
            data-testid="tour-skip"
          >
            {t('help.tour.skip')}
          </Button>
          <div className="flex gap-2">
            {index > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={prev}
                data-testid="tour-back"
              >
                {t('help.tour.back')}
              </Button>
            )}
            <Button type="button" size="sm" onClick={next} data-testid="tour-next">
              {isLast ? t('help.tour.finish') : t('help.tour.next')}
            </Button>
          </div>
        </div>
        <div className="mt-3 flex justify-center gap-1" aria-hidden>
          {steps.map((s, i) => (
            <span
              key={`${s.target ?? 'center'}:${s.titleKey}`}
              className={
                i === index ? 'h-1.5 w-4 rounded-full bg-primary' : 'size-1.5 rounded-full bg-muted'
              }
            />
          ))}
        </div>
      </div>
    </div>,
    document.body
  )
}
