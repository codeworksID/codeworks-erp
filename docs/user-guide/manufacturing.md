# Manufacturing: bills of materials, work orders and planning

This guide covers bills of materials, work orders, completion, void, the production plan and the module switch. It describes how the desktop app turns a BOM into stock movements and journal entries.

## Bills of materials and sub-assemblies

A bill of materials (BOM) says what a made item needs. An item can have one BOM, with an output quantity, component lines, labour and overhead per unit, an active switch and a note. The item can be a finished product or a sub-assembly that other BOMs use as a component.

Only stock items can have or appear on a BOM; services are refused. A component can't appear twice on the same BOM. A BOM can't include its own item, directly or through another BOM, and the chain above and below an item combined can't go deeper than 20 levels. Inactive BOMs still count for these safety checks. A BOM referenced by any work order, whatever its status, can't be deleted.

## Labour and overhead per unit

Enter labour and overhead on the BOM as amounts per unit of output. When a work order is created, the app copies the BOM's output quantity, component quantities, labour and overhead into the work order. Later BOM edits change nothing on a work order that already exists, so what was planned is what gets costed.

The BOM form shows a cost preview for one unit: each component at the warehouse average cost, plus labour and overhead.

## Work orders and explode

A work order says to make a quantity of an item in a warehouse, with an optional due date and note. Draft work orders get a number from the work order sequence (default WO-[0-999]/[YYYY], yearly reset, editable in Settings > Numbering). The required quantity of each material is its BOM line quantity multiplied by the work order quantity and divided by the BOM output quantity.

While a work order is a draft you can edit its item quantity, warehouse, due date, note and material lines. Deleting a draft removes it and unlinks its children.

Explode looks at each made component of a draft work order and works out the shortfall: required quantity minus stock on hand, minus material already needed by other draft work orders in the same warehouse, minus draft child work orders already created for that component. For every shortfall above zero it creates a draft child work order, then explodes that child too. If the chain would pass 20 levels, the whole explode is refused and nothing is created. If enough stock is on hand, no child is created.

## Completing a work order

Completing a work order records what really happened. You enter the produced quantity, and for each material the consumed quantity and scrap quantity. Consumed defaults to the required quantity and scrap defaults to zero, and both can be changed to match the shop floor.

On completion the app removes consumed plus scrap from the warehouse at the warehouse average cost, and adds the produced quantity of the finished item at its calculated unit cost. For batch-tracked materials, name the lots on each line; a line left without lots picks batches earliest expiry first. Serial-tracked materials must name one serial per unit. If the finished item is tracked, capture its batch numbers or serials as it enters stock. These lot rules match stock tracking elsewhere in the app.

Checks run before anything is written: if a material doesn't have enough stock on hand, a lot is missing or short, the finished item needs lots or serials, or the accounting period for the completion date is closed, the whole completion is refused and nothing changes.

## How the cost and the journal work

The finished unit cost is materials consumed at warehouse average cost, plus labour per unit times produced quantity, plus overhead per unit times produced quantity, divided by the produced quantity, rounded to four decimals. Scrap is issued from stock as well, but its cost isn't added to the finished unit cost. The value added to stock is produced quantity times the rounded unit cost. Scrap cost and any rounding remainder go to account 5180.

One journal entry is posted on completion, with the memo `Work order <document_number>`:

- Debit 1300 Inventory for the value added to stock.
- Debit 5180 Production Scrap when the scrap cost plus the rounding remainder is positive; credit 5180 when it's negative.
- Credit 1300 Inventory for the materials consumed plus scrap.
- Credit 5160 Applied Production Labour for the labour cost.
- Credit 5170 Applied Production Overhead for the overhead cost.

If every amount is zero, no journal is posted. The entry uses accounts 1300, 5160, 5170 and 5180; if one of the accounts it needs is missing or invalid, the completion is refused.

The work order's stock movements link back to its document number in the stock card and lot trace, so you can see which finished batch used a material lot.

## Voiding a completed work order

Void only works on a completed work order. It removes the produced quantity from stock at its original unit cost and reverses the output lots, then receives each material it consumed, including scrap, back at its original cost and lots. The completion journal is reversed in full on the completion date.

Void is refused if some of the finished stock is no longer on hand (for example it has been sold or used), if a lot can't be restored, or if the accounting period for the reversal date is closed. A refused void leaves stock, lots, the journal and the audit log unchanged.

## The production plan

The plan answers what to make and what to buy for a warehouse, defaulting to your default warehouse. It can include confirmed sales orders (default warehouse only) and reorder rules; both switches are on by default.

For a made item the plan starts with stock on hand plus open draft work orders, then subtracts materials reserved by draft work orders, open confirmed sales order demand, and demand from parent items that need it. If a reorder rule applies and the projection is at or below the reorder level, the suggestion is the larger of the rule's reorder quantity and the shortfall. Without a rule, any negative projection suggests that shortfall.

Every suggested make quantity adds component demand. A component with an active BOM becomes a make row itself when the plan suggests making more. Other components needed by a make row become buy rows when on hand plus on order, minus reserved and component demand, is negative. A buy row names a supplier when the reorder supplier rule finds one.

On the Plan tab you can edit suggested quantities, tick rows, and use Create work orders to make draft work orders or Create purchase orders to make draft purchase orders. Buy rows without a supplier can't be ticked. Because the plan subtracts open draft work orders and their reservations, creating from it doesn't double-count.

## Overdue work orders

The notification bell lists draft work orders whose due date has passed, with the item, quantity and days overdue; the first ten appear in the list. Clicking an entry opens the Manufacturing page. Completed and void work orders don't raise the alert.

## Switching the module off

If your shop doesn't make anything, open Settings > Modules and switch Manufacturing off. The Manufacturing page and its route are hidden from the app. Existing BOMs, work orders, stock movements and journals stay in the database and keep their history, and switching the module back on shows them again. Stock tracking, sales, purchasing and accounting don't depend on the module being on.
