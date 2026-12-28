/**
 * Supplier detail route (`supplierDetail`, params `{ id }`): summary cards,
 * documents, kartu hutang (statement) and contact info.
 */
import { PartyDetail } from './PartyDetail'

export function SupplierDetailPage() {
  return <PartyDetail kind="supplier" />
}
