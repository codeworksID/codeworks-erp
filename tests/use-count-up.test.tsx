/** Figures run to their new value and always end on the exact amount. */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCountUp } from '../src/renderer/lib/useCountUp'

const motion = (allowed: boolean) =>
  vi
    .spyOn(window, 'matchMedia')
    .mockImplementation((query) => ({ matches: !allowed, media: query }) as MediaQueryList)

describe('useCountUp', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('counts from zero, then from the last value, and ends exactly', () => {
    motion(true)
    const { result, rerender } = renderHook(({ v }) => useCountUp(v), {
      initialProps: { v: '1000.25' },
    })
    expect(result.current).toBe('0')
    act(() => void vi.advanceTimersByTime(200))
    expect(Number(result.current)).toBeGreaterThan(0)
    expect(Number(result.current)).toBeLessThan(1000)
    act(() => void vi.advanceTimersByTime(1000))
    expect(result.current).toBe('1000.25')

    rerender({ v: '-500' })
    act(() => void vi.advanceTimersByTime(60))
    expect(Number(result.current)).toBeGreaterThan(-500)
    act(() => void vi.advanceTimersByTime(1000))
    expect(result.current).toBe('-500')
  })

  it('rests on the value it showed before when the screen is opened again', () => {
    motion(true)
    const first = renderHook(() => useCountUp('750', 'kpi-test'))
    act(() => void vi.advanceTimersByTime(1000))
    first.unmount()
    const again = renderHook(() => useCountUp('750', 'kpi-test'))
    expect(again.result.current).toBe('750')
  })

  it('shows the exact value at once without motion', () => {
    motion(false)
    const { result, rerender } = renderHook(({ v }) => useCountUp(v), {
      initialProps: { v: '19.99' },
    })
    expect(result.current).toBe('19.99')
    rerender({ v: '20.01' })
    expect(result.current).toBe('20.01')
  })
})
