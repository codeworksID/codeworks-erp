/**
 * UsersPage — route `users` (admin only): list, create, change role /
 * display name, deactivate / reactivate and reset passwords.
 *
 * Main enforces the rules (admin-only channels, can't modify yourself,
 * keep at least one active admin, password policy); this screen maps the
 * error codes to clear Indonesian copy and disables the self-actions.
 */

import { type AuthMode, useOptionalAuth } from '@renderer/auth/AuthContext'
import { DataTable } from '@renderer/components/DataTable'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { DateCell, Field } from '@renderer/pages/shared/Field'
import { useCompanies } from '@renderer/state/Companies'
import type { ManagedUser } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import {
  KeyRound,
  LogIn,
  Pencil,
  Power,
  ShieldCheck,
  UserMinus,
  UserPlus,
  UserRoundPlus,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { RecoveryCodeCard } from './RecoveryCodeCard'

type T = (key: string, vars?: Record<string, string | number>) => string
type Role = 'admin' | 'user'

/** Translate a users:* error envelope. */
export function userErrorMessage(
  t: T,
  res: { code: string; message: string; detail?: string | undefined }
): string {
  switch (res.code) {
    case 'USERS_USERNAME_TAKEN':
      return t('users.err.usernameTaken')
    case 'USERS_INVALID_USERNAME':
      return t('users.err.invalidUsername')
    case 'USERS_WEAK_PASSWORD':
      if (res.detail === 'same_as_username') return t('users.err.passwordSameAsUsername')
      if (res.detail === 'too_simple') return t('users.err.passwordTooSimple')
      return t('users.err.passwordTooShort')
    case 'USERS_CANNOT_MODIFY_SELF':
      return t('users.err.cannotModifySelf')
    case 'USERS_LAST_ADMIN':
      return t('users.err.lastAdmin')
    case 'USERS_NOT_FOUND':
      return t('users.err.notFound')
    case 'USERS_OUTSIDE_ADMIN_SCOPE':
      return t('companies.member.sharedHint')
    case 'USERS_LAST_COMPANY':
      return t('companies.member.lastCompany')
    default:
      return plainError(res)
  }
}

function roleLabel(t: T, role: string): string {
  return role === 'admin' ? t('users.role.admin') : t('users.role.user')
}

export function UsersPage() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const auth = useOptionalAuth()
  const selfId = auth?.user?.id ?? null
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [chips, setChips] = useState<string[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<ManagedUser | null>(null)
  const [resetting, setResetting] = useState<ManagedUser | null>(null)
  const [toggling, setToggling] = useState<ManagedUser | null>(null)
  const [removing, setRemoving] = useState<ManagedUser | null>(null)
  const { companies, current, isHomeAdmin } = useCompanies()
  const severalCompanies = (companies?.length ?? 1) > 1

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await window.api.listUsers({})
      if (res?.ok && Array.isArray(res.users)) setUsers(res.users)
      // Adding / deactivating accounts can switch single-user mode on or off.
      void auth?.refreshMode()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setLoading(false)
    }
  }, [auth?.refreshMode])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const counts = useMemo(
    () => ({
      active: users.filter((u) => u.isActive).length,
      inactive: users.filter((u) => !u.isActive).length,
      admin: users.filter((u) => u.role === 'admin').length,
    }),
    [users]
  )
  const filterFn = useMemo(() => {
    if (chips.length === 0) return undefined
    return (u: ManagedUser) =>
      chips.some((c) =>
        c === 'active' ? u.isActive : c === 'inactive' ? !u.isActive : u.role === 'admin'
      )
  }, [chips])

  const toggleActive = async () => {
    if (!toggling) return
    try {
      const res = await window.api.updateUser({ id: toggling.id, isActive: !toggling.isActive })
      if (!res.ok) {
        toast?.({
          title: t('users.err.saveFailed'),
          description: userErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      toast?.({
        title: res.user.isActive
          ? t('users.activated', { name: res.user.username })
          : t('users.deactivated', { name: res.user.username }),
      })
      setToggling(null)
      await refresh()
    } catch (err) {
      toast?.({
        title: t('users.err.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }

  const removeMember = async () => {
    if (!removing) return
    try {
      const res = await window.api.call('companies:removeMember', { userId: removing.id })
      if (!res.ok) {
        toast?.({
          title: t('users.err.saveFailed'),
          description: userErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('companies.member.removed', { name: removing.username }) })
      setRemoving(null)
      await refresh()
    } catch (err) {
      toast?.({
        title: t('users.err.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<ManagedUser & RowData>()
    return [
      helper.accessor('username', {
        header: t('users.col.username'),
        cell: (info) => {
          const u = info.row.original as ManagedUser
          return (
            <span className="flex items-center gap-2">
              <span className="font-mono text-xs font-medium">{u.username}</span>
              {u.id === selfId && (
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary">
                  {t('users.you')}
                </span>
              )}
            </span>
          )
        },
      }),
      helper.accessor('displayName', {
        header: t('users.col.displayName'),
        cell: (info) => info.getValue() || <span className="text-muted-foreground">–</span>,
      }),
      helper.accessor('role', {
        header: t('users.col.role'),
        cell: (info) =>
          (info.row.original as ManagedUser).member === false ? (
            <span
              className="rounded border px-1.5 py-0.5 text-xs text-muted-foreground"
              data-testid={`user-not-member-${(info.row.original as ManagedUser).id}`}
            >
              {t('companies.member.none')}
            </span>
          ) : info.getValue() === 'admin' ? (
            <span className="inline-flex items-center gap-1 text-sm font-medium">
              <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden />
              {t('users.role.admin')}
            </span>
          ) : (
            t('users.role.user')
          ),
      }),
      helper.accessor('isActive', {
        header: t('users.col.status'),
        cell: (info) => (
          <span
            className={cn(
              'inline-flex items-center gap-1.5 text-xs',
              info.getValue() ? 'text-foreground' : 'text-muted-foreground'
            )}
          >
            <span
              className={cn(
                'size-1.5 rounded-full',
                info.getValue() ? 'bg-emerald-500' : 'bg-muted-foreground/50'
              )}
              aria-hidden
            />
            {info.getValue() ? t('users.status.active') : t('users.status.inactive')}
          </span>
        ),
      }),
      helper.accessor((u) => u.lastLoginAt ?? 0, {
        id: 'lastLogin',
        header: t('users.col.lastLogin'),
        meta: { label: t('users.col.lastLogin') },
        cell: (info) => {
          const v = (info.row.original as ManagedUser).lastLoginAt
          return v ? (
            <DateCell value={v} withTime />
          ) : (
            <span className="text-muted-foreground">{t('users.neverLoggedIn')}</span>
          )
        },
      }),
      helper.display({
        id: 'actions',
        header: () => <span className="sr-only">{t('purchasing.actions')}</span>,
        size: 160,
        cell: (info) => {
          const u = info.row.original as ManagedUser
          const isSelf = u.id === selfId
          if (u.member === false) {
            return (
              <div className="flex items-center justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-primary"
                  title={t('companies.member.add')}
                  aria-label={t('companies.member.add')}
                  onClick={() => setEditing(u)}
                  data-testid={`user-add-${u.id}`}
                >
                  <UserRoundPlus className="h-3.5 w-3.5" />
                </Button>
              </div>
            )
          }
          return (
            <div className="flex items-center justify-end gap-1" role="toolbar">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-primary"
                title={t('common.edit')}
                aria-label={t('common.edit')}
                onClick={() => setEditing(u)}
                data-testid={`user-edit-${u.id}`}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-primary"
                title={t('users.resetPassword')}
                aria-label={t('users.resetPassword')}
                onClick={() => setResetting(u)}
                data-testid={`user-reset-${u.id}`}
              >
                <KeyRound className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(
                  'h-7 w-7 text-muted-foreground',
                  u.isActive
                    ? 'hover:text-destructive'
                    : 'hover:text-emerald-700 dark:hover:text-emerald-400'
                )}
                title={
                  isSelf
                    ? t('users.err.cannotModifySelf')
                    : u.isActive
                      ? t('users.deactivate')
                      : t('users.activate')
                }
                aria-label={u.isActive ? t('users.deactivate') : t('users.activate')}
                disabled={isSelf}
                onClick={() => setToggling(u)}
                data-testid={`user-toggle-${u.id}`}
              >
                <Power className="h-3.5 w-3.5" />
              </Button>
              {severalCompanies && !isSelf && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-destructive"
                  title={t('companies.member.remove')}
                  aria-label={t('companies.member.remove')}
                  onClick={() => setRemoving(u)}
                  data-testid={`user-remove-${u.id}`}
                >
                  <UserMinus className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          )
        },
      }),
    ]
  }, [selfId, severalCompanies, t])

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-6" data-testid="users-page">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('users.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('users.subtitle')}</p>
        </div>
        <Button type="button" onClick={() => setCreateOpen(true)} data-testid="user-new">
          <UserPlus className="h-4 w-4" aria-hidden />
          {t('users.new')}
        </Button>
      </header>
      {auth?.mode && isHomeAdmin && (
        <AutoLoginCard mode={auth.mode} onChanged={() => auth.refreshMode()} />
      )}
      <RecoveryCodeCard />
      <FilterChips
        options={[
          { value: 'active', label: t('users.status.active'), count: counts.active },
          { value: 'inactive', label: t('users.status.inactive'), count: counts.inactive },
          { value: 'admin', label: t('users.role.admin'), count: counts.admin },
        ]}
        value={chips}
        onChange={setChips}
        allLabel={t('users.chipAll')}
        testId="users-chips"
      />
      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<ManagedUser>
          columns={columns}
          data={users}
          loading={loading && users.length === 0}
          {...(filterFn ? { filterFn } : {})}
          ariaLabel={t('users.title')}
          emptyState={t('users.empty')}
          emptyAction={{ label: t('users.new'), onClick: () => setCreateOpen(true) }}
          filterPlaceholder={t('users.search')}
        />
      </div>

      <UserFormDialog
        open={createOpen || editing !== null}
        user={editing}
        selfId={selfId}
        onOpenChange={(o) => {
          if (!o) {
            setCreateOpen(false)
            setEditing(null)
          }
        }}
        onSaved={() => void refresh()}
      />
      <ResetPasswordDialog user={resetting} onClose={() => setResetting(null)} />
      <ConfirmDialog
        open={toggling !== null}
        onOpenChange={(o) => !o && setToggling(null)}
        title={toggling?.isActive ? t('users.deactivateTitle') : t('users.activateTitle')}
        description={
          toggling?.isActive
            ? t('users.deactivateBody', { name: toggling?.username ?? '' })
            : t('users.activateBody', { name: toggling?.username ?? '' })
        }
        confirmLabel={toggling?.isActive ? t('users.deactivate') : t('users.activate')}
        variant={toggling?.isActive ? 'destructive' : 'default'}
        onConfirm={toggleActive}
        testId="user-toggle-confirm"
      />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={t('companies.member.remove')}
        description={t('companies.member.removeBody', {
          name: removing?.username ?? '',
          company: current?.name ?? '',
        })}
        confirmLabel={t('companies.member.remove')}
        variant="destructive"
        onConfirm={removeMember}
        testId="user-remove-confirm"
      />
    </div>
  )
}

function UserFormDialog({
  open,
  user,
  selfId,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  user: ManagedUser | null
  selfId: string | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [role, setRole] = useState<Role>('user')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [errors, setErrors] = useState<{ username?: string; password?: string; confirm?: string }>(
    {}
  )
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const isSelf = user !== null && user.id === selfId
  // Someone from another company: only their role here is asked for.
  const adding = user !== null && user.member === false

  useEffect(() => {
    if (!open) return
    setUsername(user?.username ?? '')
    setDisplayName(user?.displayName ?? '')
    setRole((user?.role as Role | undefined) ?? 'user')
    setPassword('')
    setConfirm('')
    setErrors({})
    setFormError(null)
  }, [open, user])

  const submit = async () => {
    const next: typeof errors = {}
    if (!user) {
      if (!/^[A-Za-z0-9._-]{3,64}$/.test(username.trim()))
        next.username = t('users.err.invalidUsername')
      if (password.length < 8) next.password = t('users.err.passwordTooShort')
      if (password !== confirm) next.confirm = t('users.err.passwordMismatch')
    }
    setErrors(next)
    if (Object.keys(next).length > 0) return
    setSaving(true)
    setFormError(null)
    try {
      const res = user
        ? await window.api.updateUser({
            id: user.id,
            // The name belongs to the person in every company, so send it only
            // when it changed: a role change alone needs fewer rights.
            ...(adding || (displayName.trim() || null) === user.displayName
              ? {}
              : { displayName: displayName.trim() || null }),
            ...(isSelf ? {} : { role }),
          })
        : await window.api.createUser({
            username: username.trim(),
            displayName: displayName.trim() || null,
            password,
            role,
          })
      if (!res.ok) {
        const msg = userErrorMessage(t, res)
        if (res.code === 'USERS_USERNAME_TAKEN' || res.code === 'USERS_INVALID_USERNAME')
          setErrors({ username: msg })
        else if (res.code === 'USERS_WEAK_PASSWORD') setErrors({ password: msg })
        else setFormError(msg)
        return
      }
      toast?.({
        title: user
          ? t('users.saved', { name: res.user.username })
          : t('users.created', { name: res.user.username }),
      })
      onSaved()
      onOpenChange(false)
    } catch (err) {
      setFormError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="user-form-dialog">
        <DialogHeader>
          <DialogTitle>
            {adding ? t('companies.member.add') : user ? t('users.edit') : t('users.new')}
          </DialogTitle>
          <DialogDescription>
            {adding
              ? t('companies.member.addDesc', { name: user.username })
              : user
                ? t('users.editDesc')
                : t('users.newDesc')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('users.col.username')}
            required={!user}
            error={errors.username}
            hint={user ? undefined : t('users.usernameHint')}
          >
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={Boolean(user)}
              autoComplete="off"
              className="font-mono"
              data-testid="user-username"
              autoFocus={!user}
            />
          </Field>
          {!adding && (
            <Field label={t('users.col.displayName')}>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={120}
                data-testid="user-display-name"
              />
            </Field>
          )}
          <Field
            label={t('users.col.role')}
            hint={isSelf ? t('users.err.cannotModifySelf') : t('users.roleHint')}
          >
            {(p) => (
              <Select value={role} onValueChange={(v) => setRole(v as Role)} disabled={isSelf}>
                <SelectTrigger id={p.id} data-testid="user-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">{roleLabel(t, 'user')}</SelectItem>
                  <SelectItem value="admin">{roleLabel(t, 'admin')}</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          {!user && (
            <>
              <Field
                label={t('users.password')}
                required
                error={errors.password}
                hint={t('users.passwordHint')}
              >
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  data-testid="user-password"
                />
              </Field>
              <Field label={t('users.passwordConfirm')} required error={errors.confirm}>
                <Input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  autoComplete="new-password"
                  data-testid="user-password-confirm"
                />
              </Field>
            </>
          )}
          {formError && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {formError}
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving} data-testid="user-save">
              {saving ? t('common.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ResetPasswordDialog({ user, onClose }: { user: ManagedUser | null; onClose: () => void }) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [errors, setErrors] = useState<{ password?: string; confirm?: string }>({})
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!user) return
    setPassword('')
    setConfirm('')
    setErrors({})
    setFormError(null)
  }, [user])

  const submit = async () => {
    if (!user) return
    const next: typeof errors = {}
    if (password.length < 8) next.password = t('users.err.passwordTooShort')
    if (password !== confirm) next.confirm = t('users.err.passwordMismatch')
    setErrors(next)
    if (Object.keys(next).length > 0) return
    setSaving(true)
    setFormError(null)
    try {
      const res = await window.api.resetUserPassword({ id: user.id, newPassword: password })
      if (!res.ok) {
        const msg = userErrorMessage(t, res)
        if (res.code === 'USERS_WEAK_PASSWORD') setErrors({ password: msg })
        else setFormError(msg)
        return
      }
      toast?.({ title: t('users.passwordReset', { name: user.username }) })
      onClose()
    } catch (err) {
      setFormError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={user !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="user-reset-dialog">
        <DialogHeader>
          <DialogTitle>{t('users.resetPassword')}</DialogTitle>
          <DialogDescription>
            {t('users.resetDesc', { name: user?.username ?? '' })}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('users.newPassword')}
            required
            error={errors.password}
            hint={t('users.passwordHint')}
          >
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              data-testid="user-reset-password"
              autoFocus
            />
          </Field>
          <Field label={t('users.passwordConfirm')} required error={errors.confirm}>
            <Input
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              data-testid="user-reset-confirm"
            />
          </Field>
          {formError && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {formError}
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving} data-testid="user-reset-save">
              {t('users.resetPassword')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Single-user auto sign-in preference (`auth.auto_login`). Applies only
 * while exactly one active admin exists; main re-checks on every boot.
 */
function AutoLoginCard({ mode, onChanged }: { mode: AuthMode; onChanged: () => Promise<void> }) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [saving, setSaving] = useState(false)

  const toggle = async (enabled: boolean) => {
    setSaving(true)
    try {
      const res = await window.api.setSetting({
        key: 'auth.auto_login',
        value: enabled ? '1' : '0',
      })
      if (!res.ok) throw new Error(plainError(res))
      await onChanged()
    } catch (err) {
      toast?.({
        title: t('users.err.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="flex items-start justify-between gap-4 rounded-lg border bg-card px-4 py-3"
      data-testid="auto-login-card"
    >
      <div className="min-w-0 space-y-0.5">
        <p className="flex items-center gap-2 text-sm font-medium">
          <LogIn className="h-4 w-4 text-primary" aria-hidden />
          {t('users.autoLogin.title')}
        </p>
        <p className="text-xs text-muted-foreground">{t('users.autoLogin.desc')}</p>
        <p
          className={cn(
            'text-xs font-medium',
            mode.autoLoginEnabled && !mode.autoLogin && 'text-amber-700 dark:text-amber-400'
          )}
          data-testid="auto-login-status"
        >
          {mode.autoLogin
            ? t('users.autoLogin.active')
            : !mode.autoLoginEnabled
              ? t('users.autoLogin.off')
              : t('users.autoLogin.notApplicable')}
        </p>
      </div>
      <label className="flex shrink-0 cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={mode.autoLoginEnabled}
          disabled={saving}
          onChange={(e) => void toggle(e.target.checked)}
          data-testid="auto-login-toggle"
        />
        {t('users.autoLogin.toggle')}
      </label>
    </div>
  )
}
