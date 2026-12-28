/**
 * Document lot storage (D7): lots:setDocumentLots / lots:forDocument and
 * the helpers document posting/clearing paths use to read stored lots.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { getDb } from '../db/connection'
import { getItemSettings, type RawLot, type StockLotCode, StockLotError } from './lots'

type Db = ReturnType<typeof getDb>

export type DocumentLotType =
  | 'goods_receipt'
  | 'vendor_bill'
  | 'sales_credit_note'
  | 'stock_adjustment'
  | 'delivery_order'
  | 'sales_invoice'
  | 'purchase_debit_note'
  | 'stock_transfer'

export interface DocumentLotInput {
  lineId: string
  lots: readonly RawLot[]
}

export interface DocumentLot {
  lineId: string
  lotNo: string
  qty: string
  expiryDate: string | null
  mfgDate: string | null
}

interface DocHeader {
  status: string
  warehouseId: string | null
  receiptId: string | null
  deliveryOrderId: string | null
}

interface DocLine {
  id: string
  itemId: string | null
  qty: string | null
  diffQty: string | null
  restock: number | null
}

function docError(code: StockLotCode | 'NOT_DRAFT', message: string): StockLotError {
  return new StockLotError(code as StockLotCode, message)
}

function readHeader(db: Db, docType: DocumentLotType, docId: string): DocHeader | null {
  let row: Record<string, unknown> | undefined
  switch (docType) {
    case 'goods_receipt':
      row = db
        .prepare(
          'SELECT status, warehouse_id FROM goods_receipts WHERE id = ? AND deleted_at IS NULL'
        )
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'vendor_bill':
      row = db
        .prepare(
          'SELECT status, goods_receipt_id FROM vendor_bills WHERE id = ? AND deleted_at IS NULL'
        )
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'sales_credit_note':
      row = db
        .prepare('SELECT status FROM sales_credit_notes WHERE id = ? AND deleted_at IS NULL')
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'stock_adjustment':
      row = db
        .prepare('SELECT status, warehouse_id FROM stock_adjustments WHERE id = ?')
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'delivery_order':
      row = db
        .prepare(
          'SELECT status, warehouse_id FROM delivery_orders WHERE id = ? AND deleted_at IS NULL'
        )
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'sales_invoice':
      row = db
        .prepare(
          'SELECT status, delivery_order_id FROM sales_invoices WHERE id = ? AND deleted_at IS NULL'
        )
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'purchase_debit_note':
      row = db
        .prepare('SELECT status FROM purchase_debit_notes WHERE id = ? AND deleted_at IS NULL')
        .get(docId) as Record<string, unknown> | undefined
      break
    case 'stock_transfer':
      row = db
        .prepare('SELECT status, from_warehouse_id FROM stock_transfers WHERE id = ?')
        .get(docId) as Record<string, unknown> | undefined
      break
  }
  if (!row) return null
  return {
    status: String(row.status),
    warehouseId:
      typeof row.warehouse_id === 'string'
        ? row.warehouse_id
        : typeof row.from_warehouse_id === 'string'
          ? row.from_warehouse_id
          : null,
    receiptId:
      row.goods_receipt_id === null || row.goods_receipt_id === undefined
        ? null
        : String(row.goods_receipt_id),
    deliveryOrderId:
      row.delivery_order_id === null || row.delivery_order_id === undefined
        ? null
        : String(row.delivery_order_id),
  }
}

function readDocLines(db: Db, docType: DocumentLotType, docId: string): Map<string, DocLine> {
  let rows: Array<Record<string, unknown>> = []
  let fk: string
  let select: string
  let order: string
  switch (docType) {
    case 'goods_receipt':
      select = 'id, item_id, qty'
      fk = 'goods_receipt_id'
      order = 'ORDER BY sort_order ASC, rowid ASC'
      break
    case 'vendor_bill':
      select = 'id, item_id, qty'
      fk = 'vendor_bill_id'
      order = 'ORDER BY rowid ASC'
      break
    case 'sales_credit_note':
      select = 'id, item_id, qty, restock'
      fk = 'credit_note_id'
      order = 'ORDER BY rowid ASC'
      break
    case 'stock_adjustment':
      select = 'id, item_id, diff_qty'
      fk = 'adjustment_id'
      order = 'ORDER BY rowid ASC'
      break
    case 'delivery_order':
      select = 'id, item_id, qty'
      fk = 'delivery_order_id'
      order = 'ORDER BY sort_order ASC, rowid ASC'
      break
    case 'sales_invoice':
      select = 'id, item_id, qty'
      fk = 'sales_invoice_id'
      order = 'ORDER BY rowid ASC'
      break
    case 'purchase_debit_note':
      select = 'id, item_id, qty, restock'
      fk = 'debit_note_id'
      order = 'ORDER BY rowid ASC'
      break
    case 'stock_transfer':
      select = 'id, item_id, qty'
      fk = 'transfer_id'
      order = 'ORDER BY rowid ASC'
      break
  }
  const table = {
    goods_receipt: 'goods_receipt_lines',
    vendor_bill: 'vendor_bill_lines',
    sales_credit_note: 'sales_credit_note_lines',
    stock_adjustment: 'stock_adjustment_lines',
    delivery_order: 'delivery_order_lines',
    sales_invoice: 'sales_invoice_lines',
    purchase_debit_note: 'purchase_debit_note_lines',
    stock_transfer: 'stock_transfer_lines',
  }[docType]
  rows = db.prepare(`SELECT ${select} FROM ${table} WHERE ${fk} = ? ${order}`).all(docId) as Array<
    Record<string, unknown>
  >
  const map = new Map<string, DocLine>()
  for (const row of rows) {
    map.set(String(row.id), {
      id: String(row.id),
      itemId: row.item_id === null || row.item_id === undefined ? null : String(row.item_id),
      qty: row.qty === null || row.qty === undefined ? null : String(row.qty),
      diffQty: row.diff_qty === null || row.diff_qty === undefined ? null : String(row.diff_qty),
      restock: row.restock === null || row.restock === undefined ? null : Number(row.restock),
    })
  }
  return map
}

function structuralChecks(
  raw: readonly RawLot[],
  tracking: string,
  sku: string,
  qty: Decimal
): void {
  const seen = new Set<string>()
  for (const entry of raw) {
    if (seen.has(entry.lotNo)) {
      throw new StockLotError('LOTS_DUPLICATE', `lots_duplicate: ${entry.lotNo}`)
    }
    seen.add(entry.lotNo)
  }
  if (tracking === 'serial') {
    for (const entry of raw) {
      if (!new Decimal(entry.qty).equals(1)) {
        throw new StockLotError('SERIAL_QTY', `serial_qty: ${sku}`)
      }
    }
  }
  const sum = raw.reduce((acc, entry) => acc.add(new Decimal(entry.qty)), new Decimal(0))
  if (!sum.equals(qty)) {
    throw new StockLotError('LOTS_QTY_MISMATCH', `lots_qty_mismatch: ${sku}`)
  }
}

function validateLineLots(
  db: Db,
  docType: DocumentLotType,
  header: DocHeader,
  line: DocLine,
  raw: readonly RawLot[]
): void {
  if (line.itemId === null) return
  const item = db
    .prepare('SELECT sku, item_type FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(line.itemId) as { sku: string; item_type: string } | undefined
  if (!item) return
  const settings = getItemSettings(line.itemId, db)
  const tracking = settings.tracking
  if (item.item_type === 'service' || tracking === 'none') {
    if (raw.length > 0) {
      throw new StockLotError('LOTS_NOT_TRACKED', `lots_not_tracked: ${item.sku}`)
    }
    return
  }

  let direction: 'in' | 'out' = 'in'
  let movesStock = true
  let qty = new Decimal(0)
  if (docType === 'stock_adjustment') {
    const diff = new Decimal(line.diffQty ?? '0')
    if (diff.isZero()) {
      if (raw.length === 0) return
      structuralChecks(raw, tracking, item.sku, new Decimal(0))
      return
    }
    direction = diff.gt(0) ? 'in' : 'out'
    qty = diff.abs()
  } else {
    qty = new Decimal(line.qty ?? '0')
    if (docType === 'vendor_bill') {
      direction = 'in'
      movesStock = header.receiptId === null
    } else if (docType === 'sales_credit_note') {
      direction = 'in'
      movesStock = line.restock === 1
    } else if (docType === 'sales_invoice') {
      direction = 'out'
      movesStock = header.deliveryOrderId === null
    } else if (docType === 'purchase_debit_note') {
      direction = 'out'
      movesStock = line.restock === 1
    } else if (docType === 'delivery_order' || docType === 'stock_transfer') {
      direction = 'out'
    } else {
      direction = 'in'
    }
  }

  if (!movesStock) {
    if (raw.length > 0) {
      throw new StockLotError('LOTS_NOT_ALLOWED', `lots_not_allowed: ${item.sku}`)
    }
    return
  }
  if (raw.length === 0) return
  structuralChecks(raw, tracking, item.sku, qty)
  if (direction === 'out') {
    const findLot = db.prepare('SELECT 1 FROM stock_lots WHERE item_id = ? AND lot_no = ?')
    for (const entry of raw) {
      if (!findLot.get(line.itemId, entry.lotNo)) {
        throw new StockLotError('LOT_NOT_FOUND', `lot_not_found: ${entry.lotNo}`)
      }
    }
  }
}

function requireDocument(
  db: Db,
  docType: DocumentLotType,
  docId: string,
  draft: boolean
): { header: DocHeader; lines: Map<string, DocLine> } {
  const header = readHeader(db, docType, docId)
  if (!header) throw docError('NOT_FOUND', `document_not_found: ${docId}`)
  if (draft && header.status !== 'draft') {
    throw docError('NOT_DRAFT' as StockLotCode, `document_not_draft: ${docId}`)
  }
  return { header, lines: readDocLines(db, docType, docId) }
}

/** D7 replace-all storage of a draft document's lots. */
export function setDocumentLots(input: {
  docType: DocumentLotType
  docId: string
  lines: readonly DocumentLotInput[]
}): DocumentLot[] {
  const db = getDb()
  const { header, lines: docLines } = requireDocument(db, input.docType, input.docId, true)
  for (const line of input.lines) {
    if (!docLines.has(line.lineId)) {
      throw docError('NOT_FOUND', `line_not_found: ${line.lineId}`)
    }
  }
  for (const line of input.lines) {
    const docLine = docLines.get(line.lineId) as DocLine
    validateLineLots(db, input.docType, header, docLine, line.lots)
  }
  const stored: DocumentLot[] = []
  for (const line of input.lines) {
    for (const lot of line.lots) {
      stored.push({
        lineId: line.lineId,
        lotNo: lot.lotNo,
        qty: new Decimal(lot.qty).toFixed(4),
        expiryDate: lot.expiryDate ?? null,
        mfgDate: lot.mfgDate ?? null,
      })
    }
  }
  db.transaction(() => {
    db.prepare('DELETE FROM document_line_lots WHERE doc_type = ? AND doc_id = ?').run(
      input.docType,
      input.docId
    )
    const insert = db.prepare(
      `INSERT INTO document_line_lots
         (id, doc_type, doc_id, line_id, lot_no, qty, expiry_date, mfg_date, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (let index = 0; index < stored.length; index += 1) {
      const row = stored[index] as DocumentLot
      insert.run(
        nanoid(),
        input.docType,
        input.docId,
        row.lineId,
        row.lotNo,
        row.qty,
        row.expiryDate,
        row.mfgDate,
        index
      )
    }
  })()
  return stored
}

/** D7 read stored lots (exists check only, any status). */
export function forDocument(input: { docType: DocumentLotType; docId: string }): DocumentLot[] {
  const db = getDb()
  requireDocument(db, input.docType, input.docId, false)
  const rows = db
    .prepare(
      `SELECT line_id, lot_no, qty, expiry_date, mfg_date
       FROM document_line_lots WHERE doc_type = ? AND doc_id = ? ORDER BY sort_order ASC`
    )
    .all(input.docType, input.docId) as Array<{
    line_id: string
    lot_no: string
    qty: string
    expiry_date: string | null
    mfg_date: string | null
  }>
  return rows.map((row) => ({
    lineId: row.line_id,
    lotNo: row.lot_no,
    qty: new Decimal(row.qty).toFixed(4),
    expiryDate: row.expiry_date,
    mfgDate: row.mfg_date,
  }))
}

/** Read the stored lots of one document line, in stored order, for posting. */
export function documentLineLots(
  db: Db,
  docType: DocumentLotType,
  docId: string,
  lineId: string
): RawLot[] {
  const rows = db
    .prepare(
      `SELECT lot_no, qty, expiry_date, mfg_date FROM document_line_lots
       WHERE doc_type = ? AND doc_id = ? AND line_id = ? ORDER BY sort_order ASC`
    )
    .all(docType, docId, lineId) as Array<{
    lot_no: string
    qty: string
    expiry_date: string | null
    mfg_date: string | null
  }>
  return rows.map((row) => ({
    lotNo: row.lot_no,
    qty: row.qty,
    expiryDate: row.expiry_date,
    mfgDate: row.mfg_date,
  }))
}

/** Clear every stored lot row of a document (line replacement / draft deletion). */
export function clearDocumentLots(db: Db, docType: DocumentLotType, docId: string): void {
  db.prepare('DELETE FROM document_line_lots WHERE doc_type = ? AND doc_id = ?').run(docType, docId)
}
