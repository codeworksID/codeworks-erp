/**
 * Handlers for surat jalan / goods receipts (`delivery:`, `receipts:`),
 * price lists (`pricing:`), commission (`commission:`), budgets
 * (`budget:`) and purchase requests (`purchaseRequests:`). Merged into the
 * module dispatcher's table; the IPC guard has already checked the
 * session and the role.
 */
import * as budget from '../budget/service'
import * as fulfil from '../fulfilment/service'
import * as pricing from '../pricing/service'
import * as requests from '../purchasing/requests'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

const done = (fn: () => void) => {
  fn()
  return { ok: true }
}

export function commerceHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'delivery:list': wrap((d) => ({ ok: true, deliveries: fulfil.listDeliveries(d) })),
    'delivery:get': wrap((d) => ({ ok: true, delivery: fulfil.getDelivery(d.id) })),
    'delivery:openLines': wrap((d) => ({
      ok: true,
      lines: fulfil.deliverableLines(d.salesOrderId),
    })),
    'delivery:create': wrap((d) => ({ ok: true, delivery: fulfil.createDelivery(d) })),
    'delivery:delete': wrap((d) => done(() => fulfil.deleteDelivery(d.id))),
    'delivery:ship': wrap((d) => ({ ok: true, delivery: fulfil.shipDelivery(d.id) })),
    'delivery:void': wrap((d) => ({ ok: true, delivery: fulfil.voidDelivery(d.id) })),
    'delivery:invoice': wrap((d) => ({ ok: true, ...fulfil.invoiceDelivery(d) })),

    'receipts:list': wrap((d) => ({ ok: true, receipts: fulfil.listReceipts(d) })),
    'receipts:get': wrap((d) => ({ ok: true, receipt: fulfil.getReceipt(d.id) })),
    'receipts:openLines': wrap((d) => ({
      ok: true,
      lines: fulfil.receivableLines(d.purchaseOrderId),
    })),
    'receipts:create': wrap((d) => ({ ok: true, receipt: fulfil.createReceipt(d) })),
    'receipts:delete': wrap((d) => done(() => fulfil.deleteReceipt(d.id))),
    'receipts:receive': wrap((d) => ({ ok: true, receipt: fulfil.receiveReceipt(d.id) })),
    'receipts:void': wrap((d) => ({ ok: true, receipt: fulfil.voidReceipt(d.id) })),
    'receipts:bill': wrap((d) => ({ ok: true, ...fulfil.billReceipt(d) })),

    'pricing:listLists': wrap(() => ({ ok: true, lists: pricing.listPriceLists() })),
    'pricing:getList': wrap((d) => ({ ok: true, list: pricing.getPriceList(d.id) })),
    'pricing:saveList': wrap((d) => ({ ok: true, list: pricing.savePriceList(d) })),
    'pricing:deleteList': wrap((d) => done(() => pricing.deletePriceList(d.id))),
    'pricing:setItems': wrap((d) => ({ ok: true, list: pricing.setPriceListItems(d) })),
    'pricing:assignCustomers': wrap((d) => done(() => pricing.assignPriceList(d))),
    'pricing:quote': wrap((d) => ({
      ok: true,
      prices: (d.lines as Array<{ itemId: string; qty: string }>).map((l) => ({
        itemId: l.itemId,
        ...pricing.priceFor(d.customerId, l.itemId, l.qty),
      })),
    })),

    'commission:listSalespeople': wrap(() => ({
      ok: true,
      salespeople: pricing.listSalespeople(),
    })),
    'commission:saveSalesperson': wrap((d) => ({
      ok: true,
      salesperson: pricing.saveSalesperson(d),
    })),
    'commission:assignCustomers': wrap((d) => done(() => pricing.assignSalesperson(d))),
    'commission:setInvoiceSalesperson': wrap((d) => done(() => pricing.setInvoiceSalesperson(d))),
    'commission:report': wrap((d) => ({ ok: true, report: pricing.commissionReport(d) })),
    'commission:pay': wrap((d) => done(() => void pricing.payCommission(d))),
    'commission:voidPayout': wrap((d) => done(() => pricing.voidCommissionPayout(d.id))),

    'budget:list': wrap(() => ({ ok: true, budgets: budget.listBudgets() })),
    'budget:get': wrap((d) => ({ ok: true, budget: budget.getBudget(d.id) })),
    'budget:create': wrap((d) => ({ ok: true, budget: budget.createBudget(d) })),
    'budget:saveLines': wrap((d) => ({ ok: true, budget: budget.saveBudgetLines(d) })),
    'budget:delete': wrap((d) => done(() => budget.deleteBudget(d.id))),
    'budget:vsActual': wrap((d) => ({ ok: true, report: budget.budgetVsActual(d) })),

    'purchaseRequests:list': wrap((d) => ({
      ok: true,
      requests: requests.listPurchaseRequests(d),
    })),
    'purchaseRequests:create': wrap((d) => ({
      ok: true,
      request: requests.createPurchaseRequest(d),
    })),
    'purchaseRequests:update': wrap((d) => ({
      ok: true,
      request: requests.updatePurchaseRequest(d),
    })),
    'purchaseRequests:delete': wrap((d) => done(() => requests.deletePurchaseRequest(d.id))),
    'purchaseRequests:submit': wrap((d) => ({
      ok: true,
      request: requests.submitPurchaseRequest(d.id),
    })),
    'purchaseRequests:approve': wrap((d) => ({
      ok: true,
      request: requests.approvePurchaseRequest(d.id, d.note),
    })),
    'purchaseRequests:reject': wrap((d) => ({
      ok: true,
      request: requests.rejectPurchaseRequest(d.id, d.note),
    })),
    'purchaseRequests:cancel': wrap((d) => ({
      ok: true,
      request: requests.cancelPurchaseRequest(d.id),
    })),
    'purchaseRequests:order': wrap((d) => ({ ok: true, ...requests.orderPurchaseRequest(d) })),
    'purchaseRequests:getConfig': wrap(() => ({
      ok: true,
      autoApproveLimit: requests.getAutoApproveLimit(),
    })),
    'purchaseRequests:setConfig': wrap((d) =>
      done(() => requests.setAutoApproveLimit(d.autoApproveLimit))
    ),
  }
}
