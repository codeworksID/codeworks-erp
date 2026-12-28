import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

// Polyfill APIs jsdom does not implement but modern React/UI code
// expects. TanStack Virtual and the DataTable's resize observer rely
// on ResizeObserver; without a stub the layout-effect that probes
// `clientHeight` throws.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}

// Radix Dialog (and friends) probe getComputedStyle at mount time.
// jsdom has the function but it returns an empty CSSStyleDeclaration
// for any selector — Radix calls `getPropertyValue('direction')`
// inside `react-remove-scroll-bar`. Stub a minimal implementation
// that returns empty strings so the component mounts without
// throwing.
if (typeof window !== 'undefined') {
  if (
    !window.getComputedStyle ||
    (window as { getComputedStyle?: unknown }).getComputedStyle === undefined
  ) {
    Object.defineProperty(window, 'getComputedStyle', {
      value: (_elt: Element) => ({
        getPropertyValue: () => '',
      }),
      writable: true,
    })
  }
  // Radix uses matchMedia for reduced-motion / pointer queries.
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: vi.fn().mockImplementation((query: string) => ({
        // Tests read final values, so the app runs without motion.
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
      writable: true,
    })
  }
  // Radix Select's pointer-event dispatch probes pointer-capture APIs
  // that jsdom's EventTarget omits; without these stubs every pointer
  // interaction throws. Real Chromium supplies them natively.
  if (
    typeof window !== 'undefined' &&
    typeof (window.Element?.prototype as { hasPointerCapture?: unknown })?.hasPointerCapture !==
      'function'
  ) {
    const proto = window.Element.prototype as Element & {
      hasPointerCapture?: (id: number) => boolean
      setPointerCapture?: (id: number) => void
      releasePointerCapture?: (id: number) => void
    }
    proto.hasPointerCapture = () => false
    proto.setPointerCapture = () => {}
    proto.releasePointerCapture = () => {}
  }
  // Radix Select's keyboard/scroll handlers call scrollIntoView on the
  // active item; jsdom doesn't implement it.
  if (
    typeof window !== 'undefined' &&
    typeof (window.Element?.prototype as { scrollIntoView?: unknown })?.scrollIntoView !==
      'function'
  ) {
    ;(window.Element.prototype as Element & { scrollIntoView?: () => void }).scrollIntoView =
      () => {}
  }
}

// Wipe the DOM between tests so render trees do not leak across cases.
afterEach(() => {
  cleanup()
})
