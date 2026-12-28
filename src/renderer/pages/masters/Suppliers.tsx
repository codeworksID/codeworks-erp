/**
 * Suppliers list route (`suppliers`). The implementation is shared with
 * Customers in PartyListPage; row click opens `supplierDetail`.
 */
import { PartyListPage } from './PartyListPage'

export function SuppliersPage() {
  return <PartyListPage kind="supplier" />
}
