/**
 * Sales help: the Sales hub, Customers, and the sales / customer detail
 * pages. Strings live in `i18n/modules/help-sales.{en,id}.json`.
 *
 * Detail-page tours only use test ids that render on that page:
 * `sales-detail-*` come from DetailShell (every sales detail page),
 * `status-badge` is the header status pill, `party-*` / `summary-*` are
 * the customer detail page.
 */
import type { RouteKey } from '@renderer/router'
import type { HelpSection, HelpTopic, TourStep } from '../types'

/** `help.<route>.<name>` section with `.title` and steps `.s1`…`.sN`. */
function section(route: RouteKey, name: string, steps: number): HelpSection {
  const base = `help.${route}.${name}`
  return {
    titleKey: `${base}.title`,
    stepKeys: Array.from({ length: steps }, (_, i) => `${base}.s${i + 1}`),
  }
}

/** Tour step `help.<route>.tour.<name>.{title,body}`; no target = centered card. */
function step(route: RouteKey, name: string, target?: string): TourStep {
  const base = `help.${route}.tour.${name}`
  return target
    ? { target, titleKey: `${base}.title`, bodyKey: `${base}.body` }
    : { titleKey: `${base}.title`, bodyKey: `${base}.body` }
}

function tips(route: RouteKey, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `help.${route}.tip${i + 1}`)
}

export const salesTopics: readonly HelpTopic[] = [
  {
    route: 'sales',
    titleKey: 'help.sales.title',
    summaryKey: 'help.sales.summary',
    sections: [
      section('sales', 'flow', 4),
      section('sales', 'invoice', 4),
      section('sales', 'find', 4),
      section('sales', 'more', 3),
    ],
    tipKeys: tips('sales', 2),
    tour: [
      step('sales', 'tabs', 'sales-tabs'),
      step('sales', 'new', 'sales-new-button'),
      step('sales', 'toolbar', 'data-table-toolbar'),
      step('sales', 'search', 'data-table-filter-input'),
      step('sales', 'list', 'data-table-scroll'),
    ],
    related: ['customers', 'inventory', 'reports'],
  },
  {
    route: 'customers',
    titleKey: 'help.customers.title',
    summaryKey: 'help.customers.summary',
    sections: [
      section('customers', 'add', 4),
      section('customers', 'owed', 3),
      section('customers', 'import', 3),
    ],
    tipKeys: tips('customers', 2),
    tour: [
      step('customers', 'intro', 'customer-new-button'),
      step('customers', 'search', 'data-table-filter-input'),
      step('customers', 'list', 'data-table-scroll'),
    ],
    related: ['sales', 'reports'],
  },
  {
    route: 'invoiceDetail',
    titleKey: 'help.invoiceDetail.title',
    summaryKey: 'help.invoiceDetail.summary',
    sections: [
      section('invoiceDetail', 'read', 3),
      section('invoiceDetail', 'draft', 3),
      section('invoiceDetail', 'pay', 4),
      section('invoiceDetail', 'fix', 4),
    ],
    tipKeys: tips('invoiceDetail', 2),
    tour: [
      step('invoiceDetail', 'actions', 'sales-detail-titlebar'),
      step('invoiceDetail', 'header', 'invoice-detail-header'),
      step('invoiceDetail', 'lines', 'invoice-detail-lines'),
      step('invoiceDetail', 'totals', 'invoice-detail-totals'),
      step('invoiceDetail', 'side', 'sales-detail-side'),
    ],
    related: ['sales', 'customers'],
  },
  {
    route: 'quoteDetail',
    titleKey: 'help.quoteDetail.title',
    summaryKey: 'help.quoteDetail.summary',
    sections: [
      section('quoteDetail', 'flow', 4),
      section('quoteDetail', 'read', 3),
      section('quoteDetail', 'other', 3),
    ],
    tipKeys: tips('quoteDetail', 1),
    tour: [
      step('quoteDetail', 'actions', 'sales-detail-titlebar'),
      step('quoteDetail', 'status', 'status-badge'),
      step('quoteDetail', 'hint', 'sales-detail-hint'),
      step('quoteDetail', 'main', 'sales-detail-main'),
      step('quoteDetail', 'side', 'sales-detail-side'),
    ],
    related: ['sales', 'customers'],
  },
  {
    route: 'orderDetail',
    titleKey: 'help.orderDetail.title',
    summaryKey: 'help.orderDetail.summary',
    sections: [
      section('orderDetail', 'flow', 4),
      section('orderDetail', 'read', 3),
      section('orderDetail', 'other', 3),
    ],
    tipKeys: tips('orderDetail', 2),
    tour: [
      step('orderDetail', 'actions', 'sales-detail-titlebar'),
      step('orderDetail', 'status', 'status-badge'),
      step('orderDetail', 'main', 'sales-detail-main'),
      step('orderDetail', 'side', 'sales-detail-side'),
    ],
    related: ['sales', 'inventory'],
  },
  {
    route: 'creditNoteDetail',
    titleKey: 'help.creditNoteDetail.title',
    summaryKey: 'help.creditNoteDetail.summary',
    sections: [
      section('creditNoteDetail', 'read', 3),
      section('creditNoteDetail', 'post', 4),
      section('creditNoteDetail', 'create', 3),
    ],
    tipKeys: tips('creditNoteDetail', 2),
    tour: [
      step('creditNoteDetail', 'actions', 'sales-detail-titlebar'),
      step('creditNoteDetail', 'header', 'credit-note-detail-header'),
      step('creditNoteDetail', 'lines', 'credit-note-detail-lines'),
      step('creditNoteDetail', 'totals', 'credit-note-detail-totals'),
      step('creditNoteDetail', 'linked', 'credit-note-detail-linked'),
    ],
    related: ['sales', 'inventory'],
  },
  {
    route: 'customerDetail',
    titleKey: 'help.customerDetail.title',
    summaryKey: 'help.customerDetail.summary',
    sections: [
      section('customerDetail', 'overview', 3),
      section('customerDetail', 'pay', 4),
      section('customerDetail', 'docs', 3),
    ],
    tipKeys: tips('customerDetail', 2),
    tour: [
      step('customerDetail', 'name', 'party-name'),
      step('customerDetail', 'owed', 'summary-outstanding'),
      step('customerDetail', 'overdue', 'summary-overdue'),
      step('customerDetail', 'pay', 'party-pay-button'),
      step('customerDetail', 'ledger', 'party-tab-statement'),
      step('customerDetail', 'edit', 'party-edit-button'),
    ],
    related: ['customers', 'sales'],
  },
  {
    route: 'pos',
    titleKey: 'help.pos.title',
    summaryKey: 'help.pos.summary',
    sections: [
      {
        titleKey: 'help.pos.sell.title',
        stepKeys: ['help.pos.sell.s1', 'help.pos.sell.s2', 'help.pos.sell.s3', 'help.pos.sell.s4'],
      },
      {
        titleKey: 'help.pos.shift.title',
        stepKeys: ['help.pos.shift.s1', 'help.pos.shift.s2', 'help.pos.shift.s3'],
      },
    ],
    tipKeys: ['help.pos.tip1', 'help.pos.tip2'],
    tour: [
      {
        target: 'pos-scan',
        titleKey: 'help.pos.tour.scan.title',
        bodyKey: 'help.pos.tour.scan.body',
      },
      {
        target: 'pos-pay',
        titleKey: 'help.pos.tour.pay.title',
        bodyKey: 'help.pos.tour.pay.body',
      },
      {
        target: 'pos-close-shift',
        titleKey: 'help.pos.tour.close.title',
        bodyKey: 'help.pos.tour.close.body',
      },
    ],
    related: ['sales', 'inventory'],
  },
  {
    route: 'projects',
    titleKey: 'help.projects.title',
    summaryKey: 'help.projects.summary',
    sections: [
      {
        titleKey: 'help.projects.setup.title',
        stepKeys: ['help.projects.setup.s1', 'help.projects.setup.s2', 'help.projects.setup.s3'],
      },
      {
        titleKey: 'help.projects.bill.title',
        stepKeys: [
          'help.projects.bill.s1',
          'help.projects.bill.s2',
          'help.projects.bill.s3',
          'help.projects.bill.s4',
        ],
      },
      {
        titleKey: 'help.projects.profit.title',
        stepKeys: ['help.projects.profit.s1', 'help.projects.profit.s2'],
      },
    ],
    tipKeys: ['help.projects.tip1', 'help.projects.tip2'],
    tour: [
      {
        target: 'projects-new',
        titleKey: 'help.projects.tour.new.title',
        bodyKey: 'help.projects.tour.new.body',
      },
    ],
    related: ['sales', 'construction'],
  },
  {
    route: 'construction',
    titleKey: 'help.construction.title',
    summaryKey: 'help.construction.summary',
    sections: [
      {
        titleKey: 'help.construction.setup.title',
        stepKeys: [
          'help.construction.setup.s1',
          'help.construction.setup.s2',
          'help.construction.setup.s3',
        ],
      },
      {
        titleKey: 'help.construction.bill.title',
        stepKeys: [
          'help.construction.bill.s1',
          'help.construction.bill.s2',
          'help.construction.bill.s3',
          'help.construction.bill.s4',
        ],
      },
      {
        titleKey: 'help.construction.cost.title',
        stepKeys: [
          'help.construction.cost.s1',
          'help.construction.cost.s2',
          'help.construction.cost.s3',
        ],
      },
    ],
    tipKeys: ['help.construction.tip1', 'help.construction.tip2'],
    tour: [
      {
        target: 'projects-new',
        titleKey: 'help.construction.tour.new.title',
        bodyKey: 'help.construction.tour.new.body',
      },
    ],
    related: ['projects', 'purchasing'],
  },
  {
    route: 'crm',
    titleKey: 'help.crm.title',
    summaryKey: 'help.crm.summary',
    sections: [
      {
        titleKey: 'help.crm.sell.title',
        stepKeys: ['help.crm.sell.s1', 'help.crm.sell.s2', 'help.crm.sell.s3', 'help.crm.sell.s4'],
      },
      {
        titleKey: 'help.crm.remind.title',
        stepKeys: ['help.crm.remind.s1', 'help.crm.remind.s2', 'help.crm.remind.s3'],
      },
    ],
    tipKeys: ['help.crm.tip1', 'help.crm.tip2'],
    tour: [
      {
        target: 'crm-tab-leads',
        titleKey: 'help.crm.tour.leads.title',
        bodyKey: 'help.crm.tour.leads.body',
      },
      {
        target: 'crm-tab-pipeline',
        titleKey: 'help.crm.tour.pipeline.title',
        bodyKey: 'help.crm.tour.pipeline.body',
      },
      {
        target: 'crm-tab-activities',
        titleKey: 'help.crm.tour.activities.title',
        bodyKey: 'help.crm.tour.activities.body',
      },
    ],
    related: ['sales', 'customers'],
  },
]
