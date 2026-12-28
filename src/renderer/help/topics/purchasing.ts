/**
 * Purchasing help: the Purchasing hub (POs, bills, returns, AP aging), the
 * Suppliers list, and the PO / bill / debit note / supplier detail pages.
 * Strings live in `i18n/modules/help-purchasing.{en,id}.json`.
 *
 * Tour targets are existing `data-testid`s. The Suppliers list builds its
 * test ids from the party kind (`${kind}-new-button`), so its tour points
 * at the shell search button and otherwise uses centered cards.
 */
import type { HelpTopic, TourStep } from '../types'

/** `help.<route>.<section>.s1..sN` */
function steps(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}.s${i + 1}`)
}

/** Section with `count` steps under `help.<route>.<name>`. */
function section(route: string, name: string, count: number) {
  return {
    titleKey: `help.${route}.${name}.title`,
    stepKeys: steps(`help.${route}.${name}`, count),
  }
}

/** Tour step `help.<route>.tour.<name>.{title,body}`. */
function tour(route: string, name: string, target?: string): TourStep {
  return {
    ...(target ? { target } : {}),
    titleKey: `help.${route}.tour.${name}.title`,
    bodyKey: `help.${route}.tour.${name}.body`,
  }
}

export const purchasingTopics: readonly HelpTopic[] = [
  {
    route: 'purchasing',
    titleKey: 'help.purchasing.title',
    summaryKey: 'help.purchasing.summary',
    sections: [
      section('purchasing', 'order', 4),
      section('purchasing', 'bill', 5),
      section('purchasing', 'pay', 4),
      section('purchasing', 'return', 4),
    ],
    tipKeys: ['help.purchasing.tip1', 'help.purchasing.tip2', 'help.purchasing.tip3'],
    tour: [
      tour('purchasing', 'pos', 'purchasing-tab-pos'),
      tour('purchasing', 'newPo', 'purchasing-new-po-button'),
      tour('purchasing', 'filters', 'purchasing-po-filters'),
      tour('purchasing', 'bills', 'purchasing-tab-bills'),
      tour('purchasing', 'returns', 'purchasing-tab-debit-notes'),
      tour('purchasing', 'aging', 'purchasing-tab-ap'),
    ],
    related: ['suppliers', 'inventory', 'reports'],
  },
  {
    route: 'suppliers',
    titleKey: 'help.suppliers.title',
    summaryKey: 'help.suppliers.summary',
    sections: [
      section('suppliers', 'add', 4),
      section('suppliers', 'find', 4),
      section('suppliers', 'pay', 4),
      section('suppliers', 'import', 4),
    ],
    tipKeys: ['help.suppliers.tip1', 'help.suppliers.tip2'],
    tour: [
      tour('suppliers', 'list', 'data-table-scroll'),
      tour('suppliers', 'buttons', 'supplier-new-button'),
      tour('suppliers', 'search', 'topbar-search-button'),
    ],
    related: ['purchasing', 'reports'],
  },
  {
    route: 'billDetail',
    titleKey: 'help.billDetail.title',
    summaryKey: 'help.billDetail.summary',
    sections: [
      section('billDetail', 'read', 4),
      section('billDetail', 'draft', 4),
      section('billDetail', 'posted', 4),
      section('billDetail', 'undo', 3),
    ],
    tipKeys: ['help.billDetail.tip1', 'help.billDetail.tip2'],
    tour: [
      tour('billDetail', 'header', 'bill-detail-header'),
      tour('billDetail', 'totals', 'bill-detail-totals'),
      tour('billDetail', 'payments', 'purchasing-bill-payments'),
      tour('billDetail', 'linked', 'bill-detail-linked'),
      tour('billDetail', 'attachments', 'bill-detail-attachments'),
      tour('billDetail', 'print', 'purchasing-bill-pdf'),
    ],
    related: ['purchasing', 'suppliers'],
  },
  {
    route: 'poDetail',
    titleKey: 'help.poDetail.title',
    summaryKey: 'help.poDetail.summary',
    sections: [
      section('poDetail', 'read', 3),
      section('poDetail', 'flow', 4),
      section('poDetail', 'change', 4),
    ],
    tipKeys: ['help.poDetail.tip1', 'help.poDetail.tip2'],
    tour: [
      tour('poDetail', 'header', 'po-detail-header'),
      tour('poDetail', 'lines', 'po-detail-lines'),
      tour('poDetail', 'totals', 'po-detail-totals'),
      tour('poDetail', 'linked', 'po-detail-linked'),
      tour('poDetail', 'attachments', 'po-detail-attachments'),
      tour('poDetail', 'print', 'po-detail-print'),
    ],
    related: ['purchasing', 'suppliers'],
  },
  {
    route: 'debitNoteDetail',
    titleKey: 'help.debitNoteDetail.title',
    summaryKey: 'help.debitNoteDetail.summary',
    sections: [section('debitNoteDetail', 'read', 4), section('debitNoteDetail', 'actions', 4)],
    tipKeys: ['help.debitNoteDetail.tip1', 'help.debitNoteDetail.tip2'],
    tour: [
      tour('debitNoteDetail', 'header', 'debit-note-header'),
      tour('debitNoteDetail', 'bill', 'debit-note-bill-link'),
      tour('debitNoteDetail', 'lines', 'debit-note-lines'),
      tour('debitNoteDetail', 'totals', 'debit-note-totals'),
      tour('debitNoteDetail', 'print', 'debit-note-print'),
    ],
    related: ['purchasing', 'inventory'],
  },
  {
    route: 'supplierDetail',
    titleKey: 'help.supplierDetail.title',
    summaryKey: 'help.supplierDetail.summary',
    sections: [
      section('supplierDetail', 'read', 3),
      section('supplierDetail', 'pay', 4),
      section('supplierDetail', 'ledger', 3),
      section('supplierDetail', 'edit', 3),
    ],
    tipKeys: ['help.supplierDetail.tip1', 'help.supplierDetail.tip2'],
    tour: [
      tour('supplierDetail', 'summary', 'summary-outstanding'),
      tour('supplierDetail', 'overdue', 'summary-overdue'),
      tour('supplierDetail', 'pay', 'party-pay-button'),
      tour('supplierDetail', 'documents', 'party-tab-documents'),
      tour('supplierDetail', 'ledger', 'party-tab-statement'),
      tour('supplierDetail', 'edit', 'party-edit-button'),
    ],
    related: ['suppliers', 'purchasing', 'reports'],
  },
]
