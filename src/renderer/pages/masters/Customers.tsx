/**
 * Customers list route (`customers`). The implementation is shared with
 * Suppliers in PartyListPage; row click opens `customerDetail`.
 */
import { PartyListPage } from './PartyListPage'

export function CustomersPage() {
  return <PartyListPage kind="customer" />
}
