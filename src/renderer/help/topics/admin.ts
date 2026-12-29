/**
 * Admin-area help: Audit Log, Recently Deleted, Settings, Company Profile,
 * Users and Backup. Strings live in
 * `i18n/modules/help-admin.{en,id}.json`, keys under `help.<route>.*`.
 */
import type { HelpSection, HelpTopic, TourStep } from '../types'

/** A section `help.<route>.<name>` with steps `.s1` … `.s<count>`. */
function section(route: string, name: string, count: number): HelpSection {
  const base = `help.${route}.${name}`
  return {
    titleKey: `${base}.title`,
    stepKeys: Array.from({ length: count }, (_, i) => `${base}.s${i + 1}`),
  }
}

/** A tour step `help.<route>.tour.<name>` spotlighting `target`. */
function step(route: string, name: string, target: string): TourStep {
  const base = `help.${route}.tour.${name}`
  return { target, titleKey: `${base}.title`, bodyKey: `${base}.body` }
}

export const adminTopics: readonly HelpTopic[] = [
  {
    route: 'auditLog',
    titleKey: 'help.auditLog.title',
    summaryKey: 'help.auditLog.summary',
    sections: [
      section('auditLog', 'find', 4),
      section('auditLog', 'read', 3),
      section('auditLog', 'export', 3),
    ],
    tipKeys: ['help.auditLog.tip1', 'help.auditLog.tip2'],
    tour: [
      step('auditLog', 'filters', 'audit-log-filters-card'),
      step('auditLog', 'entity', 'audit-filter-entity'),
      step('auditLog', 'actor', 'audit-filter-actor'),
      step('auditLog', 'table', 'audit-log-table-card'),
      step('auditLog', 'toolbar', 'audit-log-toolbar'),
    ],
    related: ['trash', 'users'],
  },
  {
    route: 'trash',
    titleKey: 'help.trash.title',
    summaryKey: 'help.trash.summary',
    sections: [section('trash', 'restore', 4), section('trash', 'check', 4)],
    tipKeys: ['help.trash.tip1', 'help.trash.tip2'],
    tour: [
      step('trash', 'chips', 'trash-filter'),
      step('trash', 'search', 'data-table-filter-input'),
      step('trash', 'table', 'data-table-scroll'),
      step('trash', 'refresh', 'trash-refresh'),
    ],
    related: ['auditLog', 'backup'],
  },
  {
    route: 'settings',
    titleKey: 'help.settings.title',
    summaryKey: 'help.settings.summary',
    sections: [
      section('settings', 'language', 3),
      section('settings', 'design', 4),
      section('settings', 'numbering', 5),
      section('settings', 'fx', 4),
    ],
    tipKeys: ['help.settings.tip1', 'help.settings.tip2', 'help.settings.tip3'],
    tour: [
      step('settings', 'localization', 'tab-localization'),
      step('settings', 'design', 'tab-docDesigner'),
      step('settings', 'numbering', 'tab-numbering'),
      step('settings', 'fx', 'tab-fxRates'),
      step('settings', 'links', 'settings-link-backup'),
    ],
    related: ['companyProfile', 'users', 'backup'],
  },
  {
    route: 'companyProfile',
    titleKey: 'help.companyProfile.title',
    summaryKey: 'help.companyProfile.summary',
    sections: [section('companyProfile', 'fill', 4), section('companyProfile', 'logo', 4)],
    tipKeys: ['help.companyProfile.tip1', 'help.companyProfile.tip2'],
    tour: [
      step('companyProfile', 'name', 'company-name'),
      step('companyProfile', 'npwp', 'company-npwp'),
      step('companyProfile', 'logo', 'company-logo-upload'),
      step('companyProfile', 'preview', 'company-letterhead-preview'),
      step('companyProfile', 'save', 'company-save'),
    ],
    related: ['settings', 'sales'],
  },
  {
    route: 'users',
    titleKey: 'help.users.title',
    summaryKey: 'help.users.summary',
    sections: [
      section('users', 'add', 4),
      section('users', 'roles', 4),
      section('users', 'access', 5),
      section('users', 'autoLogin', 3),
    ],
    tipKeys: ['help.users.tip1', 'help.users.tip2'],
    tour: [
      step('users', 'new', 'user-new'),
      step('users', 'autoLogin', 'auto-login-card'),
      step('users', 'chips', 'users-chips'),
      step('users', 'search', 'data-table-filter-input'),
      step('users', 'table', 'data-table-scroll'),
    ],
    related: ['auditLog', 'settings'],
  },
  {
    route: 'backup',
    titleKey: 'help.backup.title',
    summaryKey: 'help.backup.summary',
    sections: [
      section('backup', 'now', 3),
      section('backup', 'auto', 3),
      section('backup', 'offsite', 3),
      section('backup', 'restore', 4),
    ],
    tipKeys: ['help.backup.tip1', 'help.backup.tip2', 'help.backup.tip3'],
    tour: [
      step('backup', 'now', 'backup-now-button'),
      step('backup', 'last', 'backup-last'),
      step('backup', 'list', 'backup-table-wrapper'),
      step('backup', 'prune', 'backup-prune-button'),
    ],
    related: ['settings', 'auditLog'],
  },
  {
    route: 'attendance',
    titleKey: 'help.attendance.title',
    summaryKey: 'help.attendance.summary',
    sections: [section('attendance', 'clock', 3), section('attendance', 'manage', 3)],
    tipKeys: ['help.attendance.tip1', 'help.attendance.tip2'],
    tour: [
      step('attendance', 'mine', 'hr-tab-mine'),
      step('attendance', 'people', 'hr-tab-people'),
    ],
    related: ['payroll', 'users'],
  },
  {
    route: 'leave',
    titleKey: 'help.leave.title',
    summaryKey: 'help.leave.summary',
    sections: [section('leave', 'ask', 3), section('leave', 'manage', 4)],
    tipKeys: ['help.leave.tip1', 'help.leave.tip2'],
    tour: [
      step('leave', 'mine', 'leave-tab-mine'),
      step('leave', 'approvals', 'leave-tab-approvals'),
      step('leave', 'settings', 'leave-tab-settings'),
    ],
    related: ['attendance', 'payroll'],
  },
  {
    route: 'expenses',
    titleKey: 'help.expenses.title',
    summaryKey: 'help.expenses.summary',
    sections: [section('expenses', 'claim', 4), section('expenses', 'manage', 4)],
    tipKeys: ['help.expenses.tip1', 'help.expenses.tip2'],
    tour: [
      step('expenses', 'mine', 'expenses-tab-mine'),
      step('expenses', 'approvals', 'expenses-tab-approvals'),
      step('expenses', 'advances', 'expenses-tab-advances'),
    ],
    related: ['accounting', 'attendance'],
  },
]
