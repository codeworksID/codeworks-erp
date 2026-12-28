import type { ManagedUser } from '@shared/ipc'
import { useEffect, useState } from 'react'

/** The people of the current company, for a picker; `users:list` is admin only, so staff get none. */
export function useUsers(isAdmin: boolean): ManagedUser[] {
  const [users, setUsers] = useState<ManagedUser[]>([])
  useEffect(() => {
    if (!isAdmin) return
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listUsers()
        if (!cancelled && res.ok) setUsers(res.users.filter((u) => u.member !== false))
      } catch {
        // Without the list the picker keeps only its current value.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [isAdmin])
  return users
}

export const userLabel = (u: Pick<ManagedUser, 'displayName' | 'username'>) =>
  u.displayName ?? u.username
