/**
 * Time bucketing for report series (sales by period, dashboard revenue
 * series). Buckets are computed in the main process's LOCAL time zone —
 * on a desktop app that is the user's own zone (WIB/WITA/WIT in
 * Indonesia), so a "day" matches the user's calendar.
 *
 *   day    key 'YYYY-MM-DD'
 *   week   key 'YYYY-MM-DD' of the Monday starting the week (ISO weeks)
 *   month  key 'YYYY-MM'
 */

export type Granularity = 'day' | 'week' | 'month'

export interface Bucket {
  key: string
  /** Inclusive start, unix seconds. */
  from: number
  /** Inclusive end, unix seconds. */
  to: number
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Local-time start of the bucket containing `d`. */
function bucketStart(d: Date, g: Granularity): Date {
  if (g === 'month') return new Date(d.getFullYear(), d.getMonth(), 1)
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  if (g === 'day') return day
  const dow = (day.getDay() + 6) % 7 // Monday = 0
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - dow)
}

function nextStart(start: Date, g: Granularity): Date {
  if (g === 'month') return new Date(start.getFullYear(), start.getMonth() + 1, 1)
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + (g === 'day' ? 1 : 7))
}

function keyOf(start: Date, g: Granularity): string {
  return g === 'month' ? `${start.getFullYear()}-${pad(start.getMonth() + 1)}` : dayKey(start)
}

/** Bucket key for a unix-seconds timestamp. */
export function bucketKey(tsUtc: number, g: Granularity): string {
  return keyOf(bucketStart(new Date(tsUtc * 1000), g), g)
}

/**
 * Every bucket overlapping [from, to] in order (so empty periods show as
 * zero). Capped at 1000 buckets to bound a runaway range.
 */
export function enumerateBuckets(from: number, to: number, g: Granularity): Bucket[] {
  const out: Bucket[] = []
  let start = bucketStart(new Date(from * 1000), g)
  while (Math.floor(start.getTime() / 1000) <= to && out.length < 1000) {
    const next = nextStart(start, g)
    out.push({
      key: keyOf(start, g),
      from: Math.floor(start.getTime() / 1000),
      to: Math.floor(next.getTime() / 1000) - 1,
    })
    start = next
  }
  return out
}

/**
 * Pick a granularity from the range length: ≤ 31 days → day,
 * ≤ 120 days → week, otherwise month.
 */
export function autoGranularity(from: number, to: number): Granularity {
  const days = (to - from) / 86_400
  if (days <= 31) return 'day'
  if (days <= 120) return 'week'
  return 'month'
}
