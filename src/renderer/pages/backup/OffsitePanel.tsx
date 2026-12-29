/**
 * Backup page, off-site part:
 *   - `OffsiteCard`: pick a Google Drive / OneDrive / Dropbox (or any)
 *     folder and a recovery password; every backup is then also copied
 *     there, encrypted.
 *   - `RestoreFromFileDialog`: pick a `.erpbak`, enter its
 *     recovery password, restore (the app restarts).
 */

import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import type { OffsiteStatusInfo } from '@shared/ipc-modules/offsite'
import { CheckCircle2, Cloud, FolderOpen, TriangleAlert, Upload } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { backupReason, isBackupReason } from './RestorePanel'

const SUBFOLDER = 'CodeWorks ERP Backup'

function inside(base: string): string {
  const sep = base.includes('/') && !base.includes('\\') ? '/' : '\\'
  return `${base.replace(/[\\/]+$/, '')}${sep}${SUBFOLDER}`
}

export function OffsiteCard({ onCopied }: { onCopied: () => void }) {
  const t = useT()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [status, setStatus] = useState<OffsiteStatusInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [folder, setFolder] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const res = await window.api.call('offsite:getStatus', {})
    if (res.ok) setStatus(res.status)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const fail = (message: string) =>
    toast?.({ title: t('offsite.failed'), description: message, variant: 'destructive' })

  const configured = status?.folder != null && status.hasPassword

  async function save() {
    const changingPassword = password !== '' || !status?.hasPassword
    if (!folder) return fail(t('offsite.needFolder'))
    if (changingPassword && password.length < 8) return fail(t('offsite.passwordShort'))
    if (changingPassword && password !== confirm) return fail(t('offsite.passwordMismatch'))
    setBusy(true)
    const res = await window.api.call('offsite:configure', {
      folder,
      ...(changingPassword ? { password } : {}),
    })
    setBusy(false)
    if (!res.ok) return fail(plainError(res))
    setStatus(res.status)
    setEditing(false)
    setPassword('')
    setConfirm('')
    toast?.({ title: t('offsite.saved') })
  }

  async function copyNow() {
    setBusy(true)
    const res = await window.api.call('offsite:copyNow', {})
    setBusy(false)
    await load()
    if (!res.ok) {
      return fail(isBackupReason(res.message) ? backupReason(t, res.message) : plainError(res))
    }
    toast?.({ title: t('offsite.copied') })
    onCopied()
  }

  async function turnOff() {
    setBusy(true)
    const res = await window.api.call('offsite:disable', {})
    setBusy(false)
    if (!res.ok) return fail(plainError(res))
    await load()
  }

  function startEdit() {
    setFolder(status?.folder ?? '')
    setPassword('')
    setConfirm('')
    setEditing(true)
  }

  return (
    <Card data-testid="offsite-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Cloud className="size-5 text-primary" aria-hidden />
          {t('offsite.title')}
        </CardTitle>
        <CardDescription>{t('offsite.desc')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {configured && !editing ? (
          <>
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[140px_1fr]">
              <dt className="text-muted-foreground">{t('offsite.folder')}</dt>
              <dd className="break-all font-mono text-xs" data-testid="offsite-folder">
                {status?.folder}
              </dd>
              <dt className="text-muted-foreground">{t('offsite.lastCopy')}</dt>
              <dd data-testid="offsite-last">
                {status?.last ? (
                  status.last.ok ? (
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2
                        className="size-4 text-emerald-700 dark:text-emerald-400"
                        aria-hidden
                      />
                      {f.dateTime(status.last.at)}
                    </span>
                  ) : (
                    <span className="inline-flex items-start gap-1 text-destructive">
                      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                      {t('offsite.lastFailed', { when: f.dateTime(status.last.at) })}{' '}
                      {status.last.error}
                    </span>
                  )
                ) : (
                  t('offsite.never')
                )}
              </dd>
              <dt className="text-muted-foreground">{t('offsite.copies')}</dt>
              <dd data-testid="offsite-count">
                {t('offsite.copiesValue', { count: status?.copies.length ?? 0 })}
              </dd>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void copyNow()} disabled={busy} data-testid="offsite-copy-now">
                <Upload className="size-4" aria-hidden />
                {t('offsite.copyNow')}
              </Button>
              <Button variant="outline" onClick={startEdit} disabled={busy}>
                {t('offsite.change')}
              </Button>
              <Button variant="ghost" onClick={() => void turnOff()} disabled={busy}>
                {t('offsite.turnOff')}
              </Button>
            </div>
          </>
        ) : !editing ? (
          <div className="flex flex-wrap gap-2">
            {status?.folder && !status.hasPassword && (
              <p
                className="w-full text-amber-700 dark:text-amber-400"
                data-testid="offsite-needs-password"
              >
                {t('offsite.needsPasswordAgain')}
              </p>
            )}
            <Button onClick={startEdit} data-testid="offsite-setup">
              <Cloud className="size-4" aria-hidden />
              {t('offsite.setup')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3" data-testid="offsite-form">
            <Field label={t('offsite.folder')} required>
              <div className="flex flex-col gap-2">
                {(status?.suggestions.length ?? 0) > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {status?.suggestions.map((s) => (
                      <Button
                        key={s.path}
                        type="button"
                        size="sm"
                        variant={folder === inside(s.path) ? 'default' : 'outline'}
                        onClick={() => setFolder(inside(s.path))}
                        data-testid={`offsite-suggest-${s.provider}`}
                      >
                        {t(`offsite.provider.${s.provider}`)}
                      </Button>
                    ))}
                  </div>
                )}
                <div className="flex gap-2">
                  <Input
                    value={folder}
                    onChange={(e) => setFolder(e.target.value)}
                    className="font-mono text-xs"
                    data-testid="offsite-folder-input"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={async () => {
                      const res = await window.api.call('offsite:pickFolder', {})
                      if (res.ok && res.path) setFolder(res.path)
                    }}
                  >
                    <FolderOpen className="size-4" aria-hidden />
                    {t('offsite.browse')}
                  </Button>
                </div>
                {(status?.suggestions.length ?? 0) === 0 && (
                  <p className="text-xs text-muted-foreground">{t('offsite.noSyncApp')}</p>
                )}
              </div>
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={status?.hasPassword ? t('offsite.newPassword') : t('offsite.password')}
                required={!status?.hasPassword}
              >
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  data-testid="offsite-password"
                />
              </Field>
              <Field label={t('offsite.confirmPassword')} required={!status?.hasPassword}>
                <Input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  autoComplete="new-password"
                  data-testid="offsite-password-confirm"
                />
              </Field>
            </div>
            <p className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              {status?.hasPassword
                ? t('offsite.passwordChangeWarning')
                : t('offsite.passwordWarning')}
            </p>
            <div className="flex gap-2">
              <Button onClick={() => void save()} disabled={busy} data-testid="offsite-save">
                {t('common.save')}
              </Button>
              <Button variant="outline" onClick={() => setEditing(false)} disabled={busy}>
                {t('common.cancel')}
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export function RestoreFromFileDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [picked, setPicked] = useState<{ name: string; createdAt: string } | null>(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setPicked(null)
      setPassword('')
      setError(null)
    }
  }, [open])

  async function pick() {
    setError(null)
    const res = await window.api.call('offsite:pickBackupFile', {})
    if (!res.ok) return setError(plainError(res))
    if (res.name && res.createdAt) setPicked({ name: res.name, createdAt: res.createdAt })
  }

  async function restore() {
    setBusy(true)
    setError(null)
    const res = await window.api.call('offsite:restoreFromFile', { password })
    setBusy(false)
    if (!res.ok) {
      setError(res.code === 'WRONG_PASSWORD' ? t('offsite.restore.wrongPassword') : plainError(res))
      return
    }
    toast?.({ title: t('backup.restore.requested') })
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent data-testid="restore-file-dialog">
        <DialogHeader>
          <DialogTitle>{t('offsite.restore.title')}</DialogTitle>
          <DialogDescription>{t('offsite.restore.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-sm">
          <Button variant="outline" onClick={() => void pick()} data-testid="restore-file-pick">
            <FolderOpen className="size-4" aria-hidden />
            {picked ? picked.name : t('offsite.restore.choose')}
          </Button>
          {picked && (
            <>
              <p className="rounded-md border bg-muted/40 px-3 py-2">
                {t('backup.page.restoreFrom', { date: f.dateTime(Date.parse(picked.createdAt)) })}
              </p>
              <Field label={t('offsite.password')} required>
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  data-testid="restore-file-password"
                />
              </Field>
              <p className="text-xs text-muted-foreground">{t('backup.restore.confirmBody')}</p>
            </>
          )}
          {error && (
            <p className="text-destructive" role="alert" data-testid="restore-file-error">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={() => void restore()}
            disabled={!picked || !password || busy}
            data-testid="restore-file-submit"
          >
            {t('backup.restore.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
