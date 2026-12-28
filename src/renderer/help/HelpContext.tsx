/**
 * HelpProvider — owns the help panel and the spotlight tour for the
 * signed-in shell. F1 toggles the panel for the current page; any
 * component can start a tour with `useHelp().startTour(steps)`.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { HelpPanel } from './HelpPanel'
import { TourOverlay } from './TourOverlay'
import type { TourStep } from './types'

export interface HelpContextValue {
  helpOpen: boolean
  openHelp: () => void
  closeHelp: () => void
  /** Run a spotlight tour; `onClose(completed)` fires when it ends. */
  startTour: (steps: readonly TourStep[], onClose?: (completed: boolean) => void) => void
  tourActive: boolean
}

const HelpContext = createContext<HelpContextValue | null>(null)

export function HelpProvider({ children }: { children: ReactNode }) {
  const [helpOpen, setHelpOpen] = useState(false)
  const [tour, setTour] = useState<{ steps: readonly TourStep[]; key: number } | null>(null)
  const onTourCloseRef = useRef<((completed: boolean) => void) | undefined>(undefined)

  const openHelp = useCallback(() => setHelpOpen(true), [])
  const closeHelp = useCallback(() => setHelpOpen(false), [])

  const startTour = useCallback(
    (steps: readonly TourStep[], onClose?: (completed: boolean) => void) => {
      setHelpOpen(false)
      onTourCloseRef.current = onClose
      // Let the panel close (and its focus trap release) before measuring.
      window.setTimeout(() => setTour({ steps, key: Date.now() }), 60)
    },
    []
  )

  const endTour = useCallback((completed: boolean) => {
    setTour(null)
    const cb = onTourCloseRef.current
    onTourCloseRef.current = undefined
    cb?.(completed)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F1') {
        e.preventDefault()
        if (!tour) setHelpOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tour])

  const value = useMemo<HelpContextValue>(
    () => ({ helpOpen, openHelp, closeHelp, startTour, tourActive: tour !== null }),
    [helpOpen, openHelp, closeHelp, startTour, tour]
  )

  return (
    <HelpContext.Provider value={value}>
      {children}
      <HelpPanel open={helpOpen} onOpenChange={setHelpOpen} />
      {tour && <TourOverlay key={tour.key} steps={tour.steps} onClose={endTour} />}
    </HelpContext.Provider>
  )
}

export function useHelp(): HelpContextValue {
  const ctx = useContext(HelpContext)
  if (!ctx) throw new Error('useHelp must be used inside <HelpProvider>')
  return ctx
}

/** Like `useHelp`, but null outside a provider (pages rendered in tests). */
export function useOptionalHelp(): HelpContextValue | null {
  return useContext(HelpContext)
}
