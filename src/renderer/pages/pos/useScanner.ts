/**
 * The till's barcode scanner: is it plugged in, and does it scan?
 *
 * Main lists the keyboard-type devices of this computer (a scanner is one of
 * them) and guesses which is the scanner. The choice belongs to this
 * computer, not to the company's data, so it lives in localStorage.
 */
import type { PosDeviceInfo } from '@shared/ipc-modules/pos'
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'

const STORAGE_KEY = 'erp.pos.scanner'
const POLL_MS = 3_000

/** A scanner types a whole code in a burst; people take far longer per key. */
const SCAN_MIN_CHARS = 4
const SCAN_MAX_MS_PER_CHAR = 50

export interface ChosenScanner {
  id: string
  name: string | null
}

export type ScannerState = 'connected' | 'disconnected' | 'none' | 'unknown'

export interface Scanner {
  /**
   * connected / disconnected: the chosen scanner is, or is not, plugged in.
   * none: nothing that looks like a scanner. unknown: cannot tell here.
   */
  state: ScannerState
  chosen: ChosenScanner | null
  devices: PosDeviceInfo[]
  /** Devices plugged in since the till was opened. */
  newIds: ReadonlySet<string>
  lastScanAt: Date | null
  choose: (device: ChosenScanner | null) => void
  markScan: () => void
}

function readChoice(): ChosenScanner | null {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (typeof raw !== 'object' || raw === null) return null
    const { id, name } = raw as Record<string, unknown>
    return typeof id === 'string' ? { id, name: typeof name === 'string' ? name : null } : null
  } catch {
    return null
  }
}

function saveChoice(choice: ChosenScanner | null): void {
  try {
    if (choice) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(choice))
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage may be blocked; the choice then lasts until the till closes.
  }
}

export function useScanner(): Scanner {
  const [supported, setSupported] = useState(false)
  const [devices, setDevices] = useState<PosDeviceInfo[]>([])
  const [newIds, setNewIds] = useState<ReadonlySet<string>>(new Set())
  const [chosen, setChosen] = useState<ChosenScanner | null>(readChoice)
  const [lastScanAt, setLastScanAt] = useState<Date | null>(null)
  const present = useRef<ReadonlySet<string> | null>(null)

  const choose = useCallback((device: ChosenScanner | null) => {
    setChosen(device)
    saveChoice(device)
  }, [])

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const res = await window.api.call('pos:scannerStatus', {})
        if (stopped) return
        if (res.ok) {
          setSupported(res.supported)
          setDevices(res.devices)
          const ids = new Set(res.devices.map((d) => d.id))
          const before = present.current
          present.current = ids
          if (before) {
            const added = [...ids].filter((id) => !before.has(id))
            if (added.length > 0) setNewIds((old) => new Set([...old, ...added]))
          }
        }
      } catch {
        // Not worth a message: the till works without this status.
      }
      if (!stopped) timer = setTimeout(() => void poll(), POLL_MS)
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [])

  // Take the one likely scanner without asking, and keep its name up to date.
  useEffect(() => {
    if (!chosen) {
      const likely = devices.filter((d) => d.likelyScanner)
      if (likely.length === 1 && likely[0]) choose({ id: likely[0].id, name: likely[0].name })
      return
    }
    const now = devices.find((d) => d.id === chosen.id)
    if (now?.name && now.name !== chosen.name) choose({ id: now.id, name: now.name })
  }, [devices, chosen, choose])

  const markScan = useCallback(() => setLastScanAt(new Date()), [])

  let state: ScannerState = 'unknown'
  if (supported) {
    if (!chosen) state = 'none'
    else state = devices.some((d) => d.id === chosen.id) ? 'connected' : 'disconnected'
  }
  return { state, chosen, devices, newIds, lastScanAt, choose, markScan }
}

/**
 * Key handler that tells a scan from typing by its speed. `onScan` runs when
 * Enter ends a fast burst of keys.
 */
export function useScanDetector(onScan: () => void): (e: KeyboardEvent) => void {
  const burst = useRef({ first: 0, last: 0, chars: 0 })
  return useCallback(
    (e: KeyboardEvent) => {
      const b = burst.current
      const at = e.timeStamp
      if (e.key === 'Enter') {
        const fast = at - b.first <= (b.chars + 1) * SCAN_MAX_MS_PER_CHAR
        if (b.chars >= SCAN_MIN_CHARS && fast) onScan()
        burst.current = { first: 0, last: 0, chars: 0 }
        return
      }
      if (e.key.length !== 1) return
      const goesOn = b.chars > 0 && at - b.last <= SCAN_MAX_MS_PER_CHAR * 2
      burst.current = goesOn
        ? { ...b, last: at, chars: b.chars + 1 }
        : { first: at, last: at, chars: 1 }
    },
    [onScan]
  )
}
