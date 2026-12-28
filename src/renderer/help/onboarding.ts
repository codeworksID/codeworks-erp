/**
 * Onboarding persistence + status helpers (settings keys are allow-listed
 * in `src/main/settings/allowlist.ts`).
 */
import type { OnboardingStatus } from '@shared/ipc'

export const CHECKLIST_DISMISSED_KEY = 'onboarding.checklist_dismissed'

export function tourSeenKey(userId: string): string {
  return `onboarding.tour_seen.${userId}`
}

/** Read one settings value ('' when missing or unavailable). */
export async function readSetting(key: string): Promise<string> {
  try {
    const res = await window.api.getSettings({})
    return res?.ok ? (res.settings.find((s) => s.key === key)?.value ?? '') : ''
  } catch {
    return ''
  }
}

export async function writeFlag(key: string, on: boolean): Promise<void> {
  try {
    await window.api.setSetting({ key, value: on ? '1' : '0' })
  } catch {
    // Best effort: worst case the dialog / checklist shows again.
  }
}

export async function fetchOnboardingStatus(): Promise<OnboardingStatus | null> {
  try {
    if (typeof window.api?.getOnboardingStatus !== 'function') return null
    const res = await window.api.getOnboardingStatus({})
    return res?.ok ? res.status : null
  } catch {
    return null
  }
}
