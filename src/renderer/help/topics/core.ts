/**
 * Core help: the first-run welcome tour of the app shell, and the
 * Dashboard tutorial. Strings live in `i18n/modules/help.{en,id}.json`.
 *
 * This file is the reference for the other topic files: one HelpTopic per
 * page, keys under `help.<route>.*`, tour targets are existing
 * `data-testid`s (missing ones are skipped at run time).
 */
import type { HelpTopic, TourStep } from '../types'

/** Welcome tour shown once per user after the first sign-in (and from the help panel). */
export const SHELL_TOUR: readonly TourStep[] = [
  { titleKey: 'help.shell.welcome.title', bodyKey: 'help.shell.welcome.body' },
  { target: 'app-shell-nav', titleKey: 'help.shell.nav.title', bodyKey: 'help.shell.nav.body' },
  {
    target: 'topbar-search-button',
    titleKey: 'help.shell.search.title',
    bodyKey: 'help.shell.search.body',
  },
  {
    target: 'notifications-bell',
    titleKey: 'help.shell.notifications.title',
    bodyKey: 'help.shell.notifications.body',
  },
  {
    target: 'topbar-help-button',
    titleKey: 'help.shell.help.title',
    bodyKey: 'help.shell.help.body',
  },
  {
    target: 'user-menu-trigger',
    titleKey: 'help.shell.user.title',
    bodyKey: 'help.shell.user.body',
  },
  {
    target: 'getting-started-card',
    titleKey: 'help.shell.checklist.title',
    bodyKey: 'help.shell.checklist.body',
  },
  { titleKey: 'help.shell.done.title', bodyKey: 'help.shell.done.body' },
]

export const coreTopics: readonly HelpTopic[] = [
  {
    route: 'dashboard',
    titleKey: 'help.dashboard.title',
    summaryKey: 'help.dashboard.summary',
    sections: [
      {
        titleKey: 'help.dashboard.read.title',
        stepKeys: ['help.dashboard.read.s1', 'help.dashboard.read.s2', 'help.dashboard.read.s3'],
      },
      {
        titleKey: 'help.dashboard.customize.title',
        stepKeys: [
          'help.dashboard.customize.s1',
          'help.dashboard.customize.s2',
          'help.dashboard.customize.s3',
        ],
      },
      {
        titleKey: 'help.dashboard.import.title',
        stepKeys: [
          'help.dashboard.import.s1',
          'help.dashboard.import.s2',
          'help.dashboard.import.s3',
        ],
      },
    ],
    tipKeys: ['help.dashboard.tip1', 'help.dashboard.tip2'],
    tour: [
      {
        target: 'getting-started-card',
        titleKey: 'help.dashboard.tour.checklist.title',
        bodyKey: 'help.dashboard.tour.checklist.body',
      },
      {
        target: 'dashboard-period',
        titleKey: 'help.dashboard.tour.period.title',
        bodyKey: 'help.dashboard.tour.period.body',
      },
      {
        target: 'dashboard-kpis',
        titleKey: 'help.dashboard.tour.kpis.title',
        bodyKey: 'help.dashboard.tour.kpis.body',
      },
      {
        target: 'dashboard-import-menu',
        titleKey: 'help.dashboard.tour.import.title',
        bodyKey: 'help.dashboard.tour.import.body',
      },
      {
        target: 'dashboard-customize',
        titleKey: 'help.dashboard.tour.customize.title',
        bodyKey: 'help.dashboard.tour.customize.body',
      },
    ],
    related: ['sales', 'inventory', 'reports'],
  },
]
