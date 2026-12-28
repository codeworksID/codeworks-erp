/**
 * POS receipt HTML for an 80 mm thermal printer (also fine on A4), printed
 * through `printDocumentHtml` (main renders it script-free).
 */
import { escapeHtml } from '@renderer/lib/documentTemplateEngine'

export interface ReceiptData {
  shopName: string
  shopAddress: string
  shopPhone: string
  documentNumber: string
  dateTime: string
  cashier: string
  lines: Array<{ name: string; qty: string; price: string; total: string }>
  subtotal: string
  tax: string | null
  total: string
  paidLines: Array<{ label: string; amount: string }>
  change: string
  labels: { total: string; tax: string; subtotal: string; change: string; thanks: string }
}

export function receiptHtml(d: ReceiptData): string {
  const row = (left: string, right: string, strong = false) =>
    `<tr${strong ? ' class="strong"' : ''}><td>${escapeHtml(left)}</td><td class="r">${escapeHtml(right)}</td></tr>`
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(d.documentNumber)}</title>
<style>
@page { size: 80mm auto; margin: 4mm; }
body { font-family: 'Consolas', 'Courier New', monospace; font-size: 11px; color: #000; margin: 0; width: 72mm; }
h1 { font-size: 13px; text-align: center; margin: 0 0 2px; }
.c { text-align: center; } .r { text-align: right; } .muted { color: #333; }
hr { border: 0; border-top: 1px dashed #000; margin: 4px 0; }
table { width: 100%; border-collapse: collapse; } td { vertical-align: top; padding: 1px 0; }
.strong td { font-weight: bold; font-size: 12px; }
</style></head><body>
<h1>${escapeHtml(d.shopName)}</h1>
${d.shopAddress ? `<div class="c muted">${escapeHtml(d.shopAddress)}</div>` : ''}
${d.shopPhone ? `<div class="c muted">${escapeHtml(d.shopPhone)}</div>` : ''}
<hr>
<div>${escapeHtml(d.documentNumber)}</div>
<div>${escapeHtml(d.dateTime)} · ${escapeHtml(d.cashier)}</div>
<hr>
<table>
${d.lines
  .map(
    (l) =>
      `<tr><td colspan="2">${escapeHtml(l.name)}</td></tr><tr><td class="muted">${escapeHtml(l.qty)} × ${escapeHtml(l.price)}</td><td class="r">${escapeHtml(l.total)}</td></tr>`
  )
  .join('\n')}
</table>
<hr>
<table>
${d.tax !== null ? row(d.labels.subtotal, d.subtotal) + row(d.labels.tax, d.tax) : ''}
${row(d.labels.total, d.total, true)}
${d.paidLines.map((p) => row(p.label, p.amount)).join('\n')}
${row(d.labels.change, d.change)}
</table>
<hr>
<div class="c">${escapeHtml(d.labels.thanks)}</div>
</body></html>`
}
