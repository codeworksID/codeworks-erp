/**
 * Customer detail route (`customerDetail`, params `{ id }`): summary cards,
 * documents, kartu piutang (statement) and contact info.
 */
import { PartyDetail } from './PartyDetail'

export function CustomerDetailPage() {
  return <PartyDetail kind="customer" />
}
