# Stock tracking, landed costs and reorder

This guide covers batch and serial tracking on items, expiry handling and alerts, the lot history, landed costs, and reorder rules. It describes how the desktop app handles each of these across stock documents.

## Where stock tracking applies

An item can be untracked, tracked by batch or lot, or tracked by serial number. Tracking follows stock through goods receipts, direct vendor bills, sales invoices, delivery notes, sales credit notes, purchase debit notes, stock adjustments, stock transfers, cashier sales, and material issued to projects.

For a tracked item, the sum of lot quantities in each warehouse always matches the stock quantity in that warehouse. Voiding a document reverses exactly the lots that the document moved: a voided goods receipt removes the lots it received, a voided invoice returns the lots it issued. Transferring stock moves its lots out of the source warehouse and into the destination warehouse; deleting a draft transfer moves nothing. A void appears in the lot history as a reverse entry against the same document.

## Turning on stock tracking

Open the item's stock settings and choose a tracking mode:

- None: no lot tracking. The item works as before.
- Batch or lot: receipts and issues name batches, with optional expiry and manufacture dates.
- Serial number: every unit carries its own serial number.

Service items can't use batch or serial tracking, and the change is refused with TRACKING_NOT_STOCK. The tracking mode is locked while the item has stock on hand: if the summed quantity across all warehouses is above zero, changing the mode is refused with TRACKING_LOCKED. The lock looks at stock on hand, not at saved documents, so an item whose stock has returned to zero can change mode. While the mode is locked, the other stock settings stay editable: the preferred supplier and the weight in kilograms. The preferred supplier feeds reorder suggestions, and the weight feeds weight-based landed cost allocation.

## Receiving with batches or serials

On a goods receipt, a direct vendor bill, or any other document that adds stock, every tracked line must carry lot rows. Each row holds a lot number, a quantity, and optionally an expiry date and a manufacture date in YYYY-MM-DD form. The lot rows on one line must add up to the line quantity, otherwise the save is refused with LOTS_QTY_MISMATCH. The same lot number can't appear twice on one line (LOTS_DUPLICATE). A lot number that already exists keeps its stored dates: a different expiry or manufacture date for the same lot number is refused with LOT_DATE_MISMATCH.

For a serial item, each row is one serial number and its quantity must be exactly 1. Any other quantity is refused with SERIAL_QTY, and a serial number that already has stock on hand can't be received again (SERIAL_IN_STOCK).

Lots on an untracked item or a service item are refused with LOTS_NOT_TRACKED. A tracked item on a line that moves no stock, such as a vendor bill linked to a goods receipt, can't carry lots (LOTS_NOT_ALLOWED). On a draft document you can save the lots before posting; replacing the document's lines clears its stored lots. Posting applies the lots to the stock movement.

## Picking stock: earliest expiry first and serials

Batch items on outbound documents use earliest-expiry-first (FEFO) when the line has no lot rows. This applies to delivery notes, sales invoices, the cashier, stock issues, stock transfers, and material issued to projects. Lots are sorted by expiry date, earliest first, with undated lots last; ties go by lot number and then creation order. Lots that have passed their expiry date sort first because their dates are earliest. A read-only suggestion call shows the allocations FEFO would take and any shortfall (shortQty) before you post.

You can also name lots on a batch line. Every named lot must exist (LOT_NOT_FOUND), must have enough quantity in the warehouse (LOT_INSUFFICIENT), and the named rows must add up to the line quantity.

Serial items never auto-pick. An outbound serial line must name each serial number, or it is refused with SERIALS_REQUIRED. A cashier sale accepts the serial numbers directly on the sale line.

## Expired batches are a warning, not a block

The app doesn't stop a transaction because a batch has passed its expiry date. A lot with an expiry date before today gets status expired; a lot whose expiry date is today or within the next 30 days gets status expiring; any other lot, or one with no expiry date, gets status ok. Expired lots remain available to FEFO and can be named on a line, so the delivery, invoice, issue, or cashier sale posts as usual.

The warning appears in the notification bell. Expired lots with stock on hand appear in the expiredLots group, which has critical severity and red styling. Lots expiring within 30 days appear in the expiringLots group, with warning severity and amber styling. Lot lists can also filter by an expiry window: setting expiringWithinDays to N keeps lots whose expiry date is on or before today plus N days, and expired lots are included.

## Batch history and expiry alerts

The lot list shows each lot with its item, status, expiry and manufacture dates, and total quantity. By default lots with zero quantity are hidden; requesting empty lots shows them. The list is ordered by expiry date with undated lots last, then by SKU and lot number.

Opening one lot shows its quantity in every warehouse, ordered by warehouse code, and the total across warehouses. The trace for a lot returns the same lot detail plus every movement of that lot in time order. Each trace row shows the warehouse, the quantity in or out, the document number, and the customer or supplier involved where the document has one. Voids are included as reverse entries on the same document.

The notification bell carries two expiry groups after the low stock group. Expired lots (expiredLots, critical) are lots with stock on hand whose expiry date is before today. Lots expiring within 30 days (expiringLots, warning) are lots with stock on hand whose expiry date is today through today plus 30 days. A group appears only when it has at least one entry, and each entry carries the lot number, the item name and SKU, the quantity on hand, and the expiry date. The bell badge counts entries in both expiry groups along with the other warning and critical groups.

## Landed costs on receipts and direct bills

A landed cost adds charges such as freight, duty, or insurance to a received goods receipt or to a posted direct vendor bill. A goods receipt must be received or billed. A direct vendor bill must be posted or paid, must have no goods receipt, and must contain at least one stock line. Other targets are refused with LANDED_COST_TARGET_NOT_RECEIVED.

Each charge either points at a service line of a posted or paid vendor bill, or is entered by hand with a description, amount, and account code. A bill line charge takes the base amount that the bill posted for that line, the service item's name as its description, and the service item's expense account code, falling back to 5900. The bill line must belong to a service item (LANDED_COST_NOT_SERVICE) and can be used by only one landed cost that isn't void (LANDED_COST_CHARGE_USED). A manual charge's account must exist and be active.

The total is allocated across the target's stock lines by quantity, value, or weight. Weight uses each item's weight in kilograms from its stock settings. If the chosen basis totals zero, the allocation is refused with LANDED_COST_NO_BASIS.

Posting decides how much of each line's allocated amount capitalizes into inventory and how much goes to cost of goods sold. The check uses the stock still on hand in the line's warehouse. If the on-hand quantity covers the full line quantity, the whole allocation is capitalized into inventory and raises the average cost. If some units have already left the warehouse, the share belonging to the units still on hand is capitalized, and the rest is expensed to cost of goods sold. The new average cost is the old average plus the capitalized amount divided by the on-hand quantity. If no units remain on hand, the whole allocation is expensed and the average cost doesn't change. The journal debits 1300 (Inventory) for the capitalized total and 5100 (Cost of goods sold) for the expensed total, and credits each charge account for its amount.

A landed cost starts as a draft, so its charges, method, target, and note can be changed or deleted. Once it's posted, editing and deleting are refused with NOT_DRAFT; a posted landed cost can only be voided. Voiding also needs the period of the reversal to be open. A void is refused with LANDED_COST_STOCK_MOVED when the number of stock movements for any line's item and warehouse has changed since the landed cost was posted. When the void succeeds, it reverses the journal and restores each warehouse's average cost to the value it had before posting.

## Reorder rules and draft purchase orders

A reorder rule sets two quantities for one item in one warehouse: a reorder level and a reorder quantity. Rules can be saved, changed, and deleted. Rules can be saved for any stock item that is not deleted; a service item is refused with REORDER_NOT_STOCK. Inactive items are skipped when suggestions and draft purchase orders are generated.

The suggestion list shows every rule for an active item where on hand plus on order is at or below the reorder level. On hand is the warehouse's stock level, or zero when there is no stock row. On order sums the remaining quantity on draft, sent, and confirmed purchase orders: quantities on purchase orders created from reorder suggestions count in the warehouse linked to that order, older orders without a link count in the default warehouse only, and quantities already received on received or billed receipts are subtracted. The suggested quantity is the rule's reorder quantity, or the deficit needed to reach the level if that is larger.

Each suggestion names a supplier when the app can find one: the item's preferred supplier from its stock settings first, then the supplier of the item's latest non-cancelled purchase order. If neither exists, the supplier is empty, and you have to pick one before creating a purchase order. Every row sent to create purchase orders needs a supplier.

Creating purchase orders from selected suggestions makes one draft purchase order per supplier and warehouse. The quantity comes from each selected row. The unit price is the latest non-cancelled purchase order price for that item from the same supplier in the same currency, or the item's default cost when the order is in the base currency; otherwise it is zero. The new purchase order is linked to its warehouse, so its open quantity counts as on order there.
