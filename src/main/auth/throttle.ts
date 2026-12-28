/**
 * Failed-login throttle (plan todo 9).
 *
 * Pure function over `login_attempts` rows. Policy:
 *
 *   - Only CONSECUTIVE failures count: a successful login resets the run.
 *   - Failures are counted over a 24-hour window (`WINDOW_SECONDS`), so
 *     the backoff tiers can actually escalate — the previous 15-minute
 *     window let failures age out before the 5- and 30-minute tiers were
 *     ever reached.
 *   - From the 5th consecutive failure on, the NEXT attempt must wait,
 *     measured from the MOST RECENT failure: 5 failures → 60s,
 *     6 → 5min, 7 or more → 30min.
 *
 * The module reads attempt rows from the caller (the service layer owns
 * the DB handle and passes them in), so the policy is unit-testable
 * without a database and without mutating state.
 */

export const MAX_FAILURES = 5
/** Window over which consecutive failures are counted (top tier = 24h). */
export const WINDOW_SECONDS = 24 * 60 * 60
/** Attempts older than this are deleted from `login_attempts`. */
export const PRUNE_AFTER_SECONDS = 7 * 24 * 60 * 60

/** Backoff tiers: 5th failure → 60s, 6th → 5min, 7th+ → 30min. */
export const BACKOFF_SECONDS = [60, 5 * 60, 30 * 60] as const

/** One throttled result: why we rejected and how long to wait. */
export interface ThrottleDecision {
  readonly throttled: boolean
  readonly retryAfterSeconds: number
  readonly recentFailures: number
}

/** A single login_attempt row, narrowed to the fields the throttle needs. */
export interface LoginAttemptRow {
  success: number
  attemptedAt: number
}

/**
 * Decide whether `username` may attempt a login right now.
 *
 * @param attempts every attempt row (successes AND failures) for the
 *                 username; order does not matter
 * @param nowSec current unix epoch seconds
 */
export function decideThrottle(
  attempts: readonly LoginAttemptRow[],
  nowSec: number
): ThrottleDecision {
  const windowStart = nowSec - WINDOW_SECONDS
  const inWindow = attempts
    .filter((a) => a.attemptedAt > windowStart)
    .sort((a, b) => a.attemptedAt - b.attemptedAt)

  // Consecutive failures since the last success (within the window).
  let lastSuccessIdx = -1
  for (let i = inWindow.length - 1; i >= 0; i--) {
    if (inWindow[i]?.success === 1) {
      lastSuccessIdx = i
      break
    }
  }
  const run = inWindow.slice(lastSuccessIdx + 1).filter((a) => a.success === 0)

  if (run.length < MAX_FAILURES) {
    return { throttled: false, retryAfterSeconds: 0, recentFailures: run.length }
  }

  const latestFailure = run[run.length - 1]?.attemptedAt ?? nowSec
  const tierIndex = Math.min(run.length - MAX_FAILURES, BACKOFF_SECONDS.length - 1)
  const backoffSeconds = BACKOFF_SECONDS[tierIndex] ?? 30 * 60
  const retryAfterSeconds = Math.max(0, latestFailure + backoffSeconds - nowSec)

  return {
    throttled: retryAfterSeconds > 0,
    retryAfterSeconds,
    recentFailures: run.length,
  }
}
