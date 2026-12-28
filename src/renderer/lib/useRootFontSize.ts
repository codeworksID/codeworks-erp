/**
 * The root font size in px. It follows the window (see `html` in
 * index.css), so anything measured in px by script has to follow it too.
 */
import { useSyncExternalStore } from 'react'

const DEFAULT_PX = 16

function read(): number {
  const px = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  return Number.isFinite(px) && px > 0 ? px : DEFAULT_PX
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}

export function useRootFontSize(): number {
  return useSyncExternalStore(subscribe, read, () => DEFAULT_PX)
}
