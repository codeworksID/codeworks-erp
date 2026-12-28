/**
 * Help topic registry. Each area owns one file under `./` and exports a
 * `HelpTopic[]`; this module indexes them by route. Detail pages without
 * their own topic fall back to their parent list page's topic.
 */
import type { RouteKey } from '@renderer/router'
import type { HelpTopic } from '../types'
import { adminTopics } from './admin'
import { coreTopics } from './core'
import { financeTopics } from './finance'
import { purchasingTopics } from './purchasing'
import { salesTopics } from './sales'

export const ALL_HELP_TOPICS: readonly HelpTopic[] = [
  ...coreTopics,
  ...financeTopics,
  ...salesTopics,
  ...purchasingTopics,
  ...adminTopics,
]

const BY_ROUTE = new Map<RouteKey, HelpTopic>(ALL_HELP_TOPICS.map((t) => [t.route, t]))

/** Topic for `route`, else for `parent` (detail page → its list page), else null. */
export function helpTopicFor(route: RouteKey, parent?: RouteKey): HelpTopic | null {
  return BY_ROUTE.get(route) ?? (parent ? BY_ROUTE.get(parent) : undefined) ?? null
}
