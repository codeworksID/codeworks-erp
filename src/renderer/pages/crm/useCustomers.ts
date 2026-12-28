import type { Party } from '@renderer/components/documents/PartyCombobox'
import { useCallback, useEffect, useState } from 'react'

/** Customers for the pickers; one created inline is added to the list. */
export function useCustomers() {
  const [customers, setCustomers] = useState<Party[]>([])
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listCustomers({})
        if (!cancelled) setCustomers(res.customers)
      } catch {
        // The picker stays empty; saving without a customer still works.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])
  const addCustomer = useCallback((c: Party) => setCustomers((prev) => [...prev, c]), [])
  return { customers, addCustomer }
}
