/** The HR setting `hr.config` (design D5). */
import type { HrConfig } from '@shared/ipc-modules/hr'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getAllSettings, setSetting } from '../settings/service'

const HR_CONFIG_SETTING = 'hr.config'

/** Missing or unreadable means switched off. */
export function getHrConfig(): HrConfig {
  const raw = getAllSettings().find((s) => s.key === HR_CONFIG_SETTING)?.value
  try {
    const parsed = JSON.parse(raw ?? 'null') as Partial<HrConfig> | null
    return { unpaidLeavePayroll: parsed?.unpaidLeavePayroll === true }
  } catch {
    return { unpaidLeavePayroll: false }
  }
}

export function setHrConfig(input: HrConfig): HrConfig {
  const next: HrConfig = { unpaidLeavePayroll: input.unpaidLeavePayroll }
  setSetting({
    key: HR_CONFIG_SETTING,
    value: JSON.stringify(next),
    actorUserId: getCurrentActorUserId(),
  })
  return next
}
