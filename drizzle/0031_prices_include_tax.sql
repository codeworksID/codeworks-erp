-- Recurring invoice templates remember whether their prices include tax.
ALTER TABLE recurring_invoices ADD COLUMN prices_include_tax INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Purchase orders were totalled with the flag but never stored it. An order
-- with tax whose total is just quantity times price had the tax inside; its
-- totals stay as they are.
UPDATE purchase_orders SET prices_include_tax = 1
WHERE prices_include_tax = 0 AND CAST(tax_amount AS REAL) > 0
  AND EXISTS (SELECT 1 FROM purchase_order_lines l WHERE l.purchase_order_id = purchase_orders.id)
  AND abs(CAST(total AS REAL) - (SELECT SUM(CAST(l.qty AS REAL) * CAST(l.unit_price AS REAL))
        FROM purchase_order_lines l WHERE l.purchase_order_id = purchase_orders.id))
      < CAST(tax_amount AS REAL) / 2;
--> statement-breakpoint
-- Bills made from a goods receipt belong to the order of that receipt.
UPDATE vendor_bills
SET purchase_order_id = (SELECT g.purchase_order_id FROM goods_receipts g
      JOIN purchase_orders p ON p.id = g.purchase_order_id WHERE g.id = vendor_bills.goods_receipt_id)
WHERE goods_receipt_id IS NOT NULL AND purchase_order_id IS NULL AND deleted_at IS NULL;
--> statement-breakpoint
-- The same for invoices made from a delivery note.
UPDATE sales_invoices
SET sales_order_id = (SELECT n.sales_order_id FROM delivery_orders n
      JOIN sales_orders o ON o.id = n.sales_order_id WHERE n.id = sales_invoices.delivery_order_id)
WHERE delivery_order_id IS NOT NULL AND sales_order_id IS NULL AND deleted_at IS NULL;
--> statement-breakpoint
-- An order is finished once its goods are all billed through receipts or
-- delivery notes and its services are on one of its bills.
UPDATE purchase_orders SET status = 'billed'
WHERE status IN ('sent', 'confirmed') AND deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM goods_receipts n
        WHERE n.purchase_order_id = purchase_orders.id AND n.status = 'billed' AND n.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM purchase_order_lines l JOIN items i ON i.id = l.item_id
        WHERE l.purchase_order_id = purchase_orders.id AND i.item_type <> 'service'
          AND CAST(l.qty AS REAL) - 0.00005 >=
            (SELECT coalesce(SUM(CAST(nl.qty AS REAL)), 0) FROM goods_receipt_lines nl
             JOIN goods_receipts n ON n.id = nl.goods_receipt_id
             WHERE nl.purchase_order_line_id = l.id AND n.status = 'billed' AND n.deleted_at IS NULL))
  AND NOT EXISTS (SELECT 1 FROM purchase_order_lines l JOIN items i ON i.id = l.item_id
        WHERE l.purchase_order_id = purchase_orders.id AND i.item_type = 'service'
        GROUP BY l.item_id
        HAVING SUM(CAST(l.qty AS REAL)) - 0.00005 >=
            (SELECT coalesce(SUM(CAST(bl.qty AS REAL)), 0) FROM vendor_bill_lines bl
             JOIN vendor_bills b ON b.id = bl.vendor_bill_id
             WHERE b.purchase_order_id = purchase_orders.id AND bl.item_id = l.item_id
               AND b.deleted_at IS NULL AND b.status <> 'void'));
--> statement-breakpoint
UPDATE sales_orders SET status = 'invoiced'
WHERE status IN ('confirmed') AND deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM delivery_orders n
        WHERE n.sales_order_id = sales_orders.id AND n.status = 'invoiced' AND n.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM sales_order_lines l JOIN items i ON i.id = l.item_id
        WHERE l.sales_order_id = sales_orders.id AND i.item_type <> 'service'
          AND CAST(l.qty AS REAL) - 0.00005 >=
            (SELECT coalesce(SUM(CAST(nl.qty AS REAL)), 0) FROM delivery_order_lines nl
             JOIN delivery_orders n ON n.id = nl.delivery_order_id
             WHERE nl.sales_order_line_id = l.id AND n.status = 'invoiced' AND n.deleted_at IS NULL))
  AND NOT EXISTS (SELECT 1 FROM sales_order_lines l JOIN items i ON i.id = l.item_id
        WHERE l.sales_order_id = sales_orders.id AND i.item_type = 'service'
        GROUP BY l.item_id
        HAVING SUM(CAST(l.qty AS REAL)) - 0.00005 >=
            (SELECT coalesce(SUM(CAST(bl.qty AS REAL)), 0) FROM sales_invoice_lines bl
             JOIN sales_invoices b ON b.id = bl.sales_invoice_id
             WHERE b.sales_order_id = sales_orders.id AND bl.item_id = l.item_id
               AND b.deleted_at IS NULL AND b.status <> 'void'));
