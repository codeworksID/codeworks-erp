/**
 * Customers + inventory items for sales screens, with append helpers for
 * the inline "+ Tambah baru" creates.
 */
import { plainError } from '@renderer/lib/plainError'
import type { Customer, InventoryItem } from '@shared/ipc'
import { useCallback, useEffect, useState } from 'react'

export interface SalesMasters {
  customers: Customer[]
  items: InventoryItem[]
  loaded: boolean
  error: string | null
  addCustomer: (c: Customer) => void
  addItem: (i: InventoryItem) => void
  reload: () => Promise<void>
}

export function useSalesMasters(): SalesMasters {
  const [customers, setCustomers] = useState<Customer[]>([])
  const [items, setItems] = useState<InventoryItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      const [c, i] = await Promise.all([
        window.api.listCustomers({}),
        window.api.listInventoryItems({}),
      ])
      setCustomers(c.customers)
      setItems(i.items)
      setError(null)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setLoaded(true)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const addCustomer = useCallback(
    (c: Customer) => setCustomers((prev) => [...prev.filter((p) => p.id !== c.id), c]),
    []
  )
  const addItem = useCallback(
    (i: InventoryItem) => setItems((prev) => [...prev.filter((p) => p.id !== i.id), i]),
    []
  )

  return { customers, items, loaded, error, addCustomer, addItem, reload }
}
