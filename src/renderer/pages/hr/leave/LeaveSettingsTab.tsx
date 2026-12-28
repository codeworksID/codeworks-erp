/** Whether payroll takes approved unpaid leave off the salary (admins). */
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { useCallback, useState } from 'react'
import { useAct, useHrData } from '../kit'

export function LeaveSettingsTab() {
  const t = useT()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const [saving, setSaving] = useState(false)
  const { data, error, reload } = useHrData(
    useCallback(() => window.api.call('hr:getConfig', {}), [])
  )
  if (error) return <ErrorNotice message={error} testId="leave-settings-error" />
  if (!data) return null

  async function change(unpaidLeavePayroll: boolean) {
    setSaving(true)
    if (await act(() => window.api.call('hr:setConfig', { unpaidLeavePayroll }))) {
      toast?.({ title: t('hr.settings.saved') })
      await reload()
    }
    setSaving(false)
  }

  return (
    <label className="flex items-start gap-3 rounded-lg border bg-card p-4">
      <input
        type="checkbox"
        className="mt-0.5 size-4 accent-primary"
        checked={data.config.unpaidLeavePayroll}
        disabled={saving}
        onChange={(e) => void change(e.target.checked)}
        data-testid="leave-unpaid-payroll"
      />
      <span>
        <span className="block text-sm font-medium">{t('hr.settings.unpaidLeave')}</span>
        <span className="block text-sm text-muted-foreground">
          {t('hr.settings.unpaidLeaveBody')}
        </span>
      </span>
    </label>
  )
}
