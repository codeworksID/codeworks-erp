/**
 * Help content model. Every string is an i18n key (help module files
 * `i18n/modules/help*.{en,id}.json`), so tutorials follow the UI locale.
 */
import type { RouteKey } from '@renderer/router'

/** One spotlight step. `target` is a `data-testid`; omit it for a centered card. */
export interface TourStep {
  readonly target?: string
  readonly titleKey: string
  readonly bodyKey: string
}

/** A titled how-to: an ordered list of steps. */
export interface HelpSection {
  readonly titleKey: string
  readonly stepKeys: readonly string[]
}

/** The tutorial shown by the (?) button for one page. */
export interface HelpTopic {
  readonly route: RouteKey
  readonly titleKey: string
  /** One or two sentences: what this page is for. */
  readonly summaryKey: string
  readonly sections: readonly HelpSection[]
  readonly tipKeys?: readonly string[]
  /** "Show me around" spotlight tour of this page (steps with missing targets are skipped). */
  readonly tour?: readonly TourStep[]
  /** Pages worth visiting next. */
  readonly related?: readonly RouteKey[]
}
