/**
 * Finance-area help: Inventory, Item detail, Accounting and Reports.
 * Strings live in `i18n/modules/help-finance.{en,id}.json`.
 */
import type { HelpTopic } from '../types'

export const financeTopics: readonly HelpTopic[] = [
  {
    route: 'inventory',
    titleKey: 'help.inventory.title',
    summaryKey: 'help.inventory.summary',
    sections: [
      {
        titleKey: 'help.inventory.add.title',
        stepKeys: [
          'help.inventory.add.s1',
          'help.inventory.add.s2',
          'help.inventory.add.s3',
          'help.inventory.add.s4',
        ],
      },
      {
        titleKey: 'help.inventory.count.title',
        stepKeys: [
          'help.inventory.count.s1',
          'help.inventory.count.s2',
          'help.inventory.count.s3',
          'help.inventory.count.s4',
          'help.inventory.count.s5',
        ],
      },
      {
        titleKey: 'help.inventory.transfer.title',
        stepKeys: [
          'help.inventory.transfer.s1',
          'help.inventory.transfer.s2',
          'help.inventory.transfer.s3',
          'help.inventory.transfer.s4',
        ],
      },
      {
        titleKey: 'help.inventory.import.title',
        stepKeys: [
          'help.inventory.import.s1',
          'help.inventory.import.s2',
          'help.inventory.import.s3',
        ],
      },
    ],
    tipKeys: ['help.inventory.tip1', 'help.inventory.tip2', 'help.inventory.tip3'],
    tour: [
      {
        target: 'inventory-new-item-button',
        titleKey: 'help.inventory.tour.new.title',
        bodyKey: 'help.inventory.tour.new.body',
      },
      {
        target: 'item-import-button',
        titleKey: 'help.inventory.tour.import.title',
        bodyKey: 'help.inventory.tour.import.body',
      },
      {
        target: 'inventory-chips',
        titleKey: 'help.inventory.tour.chips.title',
        bodyKey: 'help.inventory.tour.chips.body',
      },
      {
        target: 'inventory-warehouse-filter',
        titleKey: 'help.inventory.tour.warehouse.title',
        bodyKey: 'help.inventory.tour.warehouse.body',
      },
      {
        target: 'inventory-tabtrigger-adjustments',
        titleKey: 'help.inventory.tour.adjustments.title',
        bodyKey: 'help.inventory.tour.adjustments.body',
      },
      {
        target: 'inventory-tabtrigger-transfers',
        titleKey: 'help.inventory.tour.transfers.title',
        bodyKey: 'help.inventory.tour.transfers.body',
      },
    ],
    related: ['purchasing', 'sales', 'reports'],
  },
  {
    route: 'manufacturing',
    titleKey: 'help.manufacturing.title',
    summaryKey: 'help.manufacturing.summary',
    sections: [
      {
        titleKey: 'help.manufacturing.bom.title',
        stepKeys: [
          'help.manufacturing.bom.s1',
          'help.manufacturing.bom.s2',
          'help.manufacturing.bom.s3',
          'help.manufacturing.bom.s4',
        ],
      },
      {
        titleKey: 'help.manufacturing.workOrder.title',
        stepKeys: [
          'help.manufacturing.workOrder.s1',
          'help.manufacturing.workOrder.s2',
          'help.manufacturing.workOrder.s3',
          'help.manufacturing.workOrder.s4',
        ],
      },
      {
        titleKey: 'help.manufacturing.plan.title',
        stepKeys: [
          'help.manufacturing.plan.s1',
          'help.manufacturing.plan.s2',
          'help.manufacturing.plan.s3',
        ],
      },
    ],
    tipKeys: ['help.manufacturing.tip1', 'help.manufacturing.tip2'],
    tour: [
      {
        target: 'manufacturing-tab-boms',
        titleKey: 'help.manufacturing.tour.boms.title',
        bodyKey: 'help.manufacturing.tour.boms.body',
      },
      {
        target: 'manufacturing-tab-work-orders',
        titleKey: 'help.manufacturing.tour.workOrders.title',
        bodyKey: 'help.manufacturing.tour.workOrders.body',
      },
      {
        target: 'manufacturing-tab-plan',
        titleKey: 'help.manufacturing.tour.plan.title',
        bodyKey: 'help.manufacturing.tour.plan.body',
      },
    ],
    related: ['inventory', 'purchasing', 'sales'],
  },
  {
    route: 'itemDetail',
    titleKey: 'help.itemDetail.title',
    summaryKey: 'help.itemDetail.summary',
    sections: [
      {
        titleKey: 'help.itemDetail.read.title',
        stepKeys: ['help.itemDetail.read.s1', 'help.itemDetail.read.s2', 'help.itemDetail.read.s3'],
      },
      {
        titleKey: 'help.itemDetail.card.title',
        stepKeys: [
          'help.itemDetail.card.s1',
          'help.itemDetail.card.s2',
          'help.itemDetail.card.s3',
          'help.itemDetail.card.s4',
        ],
      },
      {
        titleKey: 'help.itemDetail.manage.title',
        stepKeys: [
          'help.itemDetail.manage.s1',
          'help.itemDetail.manage.s2',
          'help.itemDetail.manage.s3',
        ],
      },
    ],
    tipKeys: ['help.itemDetail.tip1', 'help.itemDetail.tip2'],
    tour: [
      {
        target: 'item-stat-qty',
        titleKey: 'help.itemDetail.tour.stats.title',
        bodyKey: 'help.itemDetail.tour.stats.body',
      },
      {
        target: 'item-stock-button',
        titleKey: 'help.itemDetail.tour.stock.title',
        bodyKey: 'help.itemDetail.tour.stock.body',
      },
      {
        target: 'item-edit-button',
        titleKey: 'help.itemDetail.tour.edit.title',
        bodyKey: 'help.itemDetail.tour.edit.body',
      },
      {
        target: 'item-warehouse-card',
        titleKey: 'help.itemDetail.tour.warehouses.title',
        bodyKey: 'help.itemDetail.tour.warehouses.body',
      },
      {
        target: 'stock-card-panel',
        titleKey: 'help.itemDetail.tour.card.title',
        bodyKey: 'help.itemDetail.tour.card.body',
      },
      {
        target: 'item-attachments',
        titleKey: 'help.itemDetail.tour.attachments.title',
        bodyKey: 'help.itemDetail.tour.attachments.body',
      },
    ],
    related: ['inventory', 'purchasing', 'reports'],
  },
  {
    route: 'accounting',
    titleKey: 'help.accounting.title',
    summaryKey: 'help.accounting.summary',
    sections: [
      {
        titleKey: 'help.accounting.chart.title',
        stepKeys: [
          'help.accounting.chart.s1',
          'help.accounting.chart.s2',
          'help.accounting.chart.s3',
          'help.accounting.chart.s4',
        ],
      },
      {
        titleKey: 'help.accounting.journal.title',
        stepKeys: [
          'help.accounting.journal.s1',
          'help.accounting.journal.s2',
          'help.accounting.journal.s3',
          'help.accounting.journal.s4',
        ],
      },
      {
        titleKey: 'help.accounting.ledger.title',
        stepKeys: [
          'help.accounting.ledger.s1',
          'help.accounting.ledger.s2',
          'help.accounting.ledger.s3',
          'help.accounting.ledger.s4',
        ],
      },
    ],
    tipKeys: ['help.accounting.tip1', 'help.accounting.tip2', 'help.accounting.tip3'],
    tour: [
      {
        target: 'accounting-tab-chart',
        titleKey: 'help.accounting.tour.chart.title',
        bodyKey: 'help.accounting.tour.chart.body',
      },
      {
        target: 'accounting-type-chips',
        titleKey: 'help.accounting.tour.types.title',
        bodyKey: 'help.accounting.tour.types.body',
      },
      {
        target: 'accounting-new-account-button',
        titleKey: 'help.accounting.tour.newAccount.title',
        bodyKey: 'help.accounting.tour.newAccount.body',
      },
      {
        target: 'accounting-tab-journal',
        titleKey: 'help.accounting.tour.journal.title',
        bodyKey: 'help.accounting.tour.journal.body',
      },
      {
        target: 'accounting-tab-balances',
        titleKey: 'help.accounting.tour.balances.title',
        bodyKey: 'help.accounting.tour.balances.body',
      },
      {
        target: 'period-lock-control',
        titleKey: 'help.accounting.tour.periodLock.title',
        bodyKey: 'help.accounting.tour.periodLock.body',
      },
    ],
    related: ['reports', 'sales', 'purchasing'],
  },
  {
    route: 'bank',
    titleKey: 'help.bank.title',
    summaryKey: 'help.bank.summary',
    sections: [
      {
        titleKey: 'help.bank.import.title',
        stepKeys: ['help.bank.import.s1', 'help.bank.import.s2', 'help.bank.import.s3'],
      },
      {
        titleKey: 'help.bank.match.title',
        stepKeys: [
          'help.bank.match.s1',
          'help.bank.match.s2',
          'help.bank.match.s3',
          'help.bank.match.s4',
        ],
      },
    ],
    tipKeys: ['help.bank.tip1', 'help.bank.tip2'],
    tour: [
      {
        target: 'bank-account',
        titleKey: 'help.bank.tour.account.title',
        bodyKey: 'help.bank.tour.account.body',
      },
      {
        target: 'bank-import',
        titleKey: 'help.bank.tour.import.title',
        bodyKey: 'help.bank.tour.import.body',
      },
      {
        target: 'bank-auto-match',
        titleKey: 'help.bank.tour.auto.title',
        bodyKey: 'help.bank.tour.auto.body',
      },
    ],
    related: ['accounting', 'reports'],
  },
  {
    route: 'assets',
    titleKey: 'help.assets.title',
    summaryKey: 'help.assets.summary',
    sections: [
      {
        titleKey: 'help.assets.add.title',
        stepKeys: ['help.assets.add.s1', 'help.assets.add.s2', 'help.assets.add.s3'],
      },
      {
        titleKey: 'help.assets.run.title',
        stepKeys: ['help.assets.run.s1', 'help.assets.run.s2', 'help.assets.run.s3'],
      },
    ],
    tipKeys: ['help.assets.tip1'],
    tour: [
      {
        target: 'assets-new',
        titleKey: 'help.assets.tour.new.title',
        bodyKey: 'help.assets.tour.new.body',
      },
      {
        target: 'assets-run',
        titleKey: 'help.assets.tour.run.title',
        bodyKey: 'help.assets.tour.run.body',
      },
    ],
    related: ['accounting', 'reports'],
  },
  {
    route: 'reports',
    titleKey: 'help.reports.title',
    summaryKey: 'help.reports.summary',
    sections: [
      {
        titleKey: 'help.reports.pick.title',
        stepKeys: [
          'help.reports.pick.s1',
          'help.reports.pick.s2',
          'help.reports.pick.s3',
          'help.reports.pick.s4',
        ],
      },
      {
        titleKey: 'help.reports.fin.title',
        stepKeys: [
          'help.reports.fin.s1',
          'help.reports.fin.s2',
          'help.reports.fin.s3',
          'help.reports.fin.s4',
        ],
      },
      {
        titleKey: 'help.reports.aging.title',
        stepKeys: ['help.reports.aging.s1', 'help.reports.aging.s2', 'help.reports.aging.s3'],
      },
      {
        titleKey: 'help.reports.export.title',
        stepKeys: [
          'help.reports.export.s1',
          'help.reports.export.s2',
          'help.reports.export.s3',
          'help.reports.export.s4',
        ],
      },
    ],
    tipKeys: ['help.reports.tip1', 'help.reports.tip2', 'help.reports.tip3'],
    tour: [
      // Wide windows show the side list, narrow ones the dropdown; the hidden one is skipped.
      {
        target: 'reports-nav',
        titleKey: 'help.reports.tour.nav.title',
        bodyKey: 'help.reports.tour.nav.body',
      },
      {
        target: 'reports-picker',
        titleKey: 'help.reports.tour.nav.title',
        bodyKey: 'help.reports.tour.nav.body',
      },
      {
        target: 'reports-view',
        titleKey: 'help.reports.tour.view.title',
        bodyKey: 'help.reports.tour.view.body',
      },
      {
        target: 'report-actions',
        titleKey: 'help.reports.tour.actions.title',
        bodyKey: 'help.reports.tour.actions.body',
      },
    ],
    related: ['accounting', 'dashboard', 'sales'],
  },
  {
    route: 'payroll',
    titleKey: 'help.payroll.title',
    summaryKey: 'help.payroll.summary',
    sections: [
      {
        titleKey: 'help.payroll.setup.title',
        stepKeys: ['help.payroll.setup.s1', 'help.payroll.setup.s2', 'help.payroll.setup.s3'],
      },
      {
        titleKey: 'help.payroll.run.title',
        stepKeys: [
          'help.payroll.run.s1',
          'help.payroll.run.s2',
          'help.payroll.run.s3',
          'help.payroll.run.s4',
        ],
      },
    ],
    tipKeys: ['help.payroll.tip1', 'help.payroll.tip2', 'help.payroll.tip3'],
    tour: [
      {
        target: 'payroll-tab-employees',
        titleKey: 'help.payroll.tour.employees.title',
        bodyKey: 'help.payroll.tour.employees.body',
      },
      {
        target: 'payroll-new-run',
        titleKey: 'help.payroll.tour.run.title',
        bodyKey: 'help.payroll.tour.run.body',
      },
    ],
    related: ['accounting', 'reports'],
  },
]
