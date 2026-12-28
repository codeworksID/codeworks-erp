/**
 * Help content integrity:
 *   - every page (param-less route) has a tutorial,
 *   - every i18n key a topic / tour uses exists in BOTH en and id,
 *   - every tour target is a literal data-testid that exists in the
 *     renderer source (so tours never point at nothing by design),
 *   - related links point at real param-less routes.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SHELL_TOUR } from '../src/renderer/help/topics/core'
import { ALL_HELP_TOPICS } from '../src/renderer/help/topics/index'
import type { HelpTopic, TourStep } from '../src/renderer/help/types'
import { MESSAGES } from '../src/renderer/i18n/catalog'
import { ROUTES } from '../src/renderer/router'

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.tsx?$/.test(name) ? [p] : []
  })
}

const SOURCE = walk(resolve('src/renderer'))
  .filter((p) => !p.includes(`${join('renderer', 'help')}`))
  .map((p) => readFileSync(p, 'utf8'))
  .join('\n')

function testIdExists(id: string): boolean {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`(data-testid|testId)=\\{?\\s*["'\`]${esc}["'\`]`).test(SOURCE)) return true
  // The shared customer/supplier list (PartyListPage) builds its ids as
  // `${kind}-…` with kind = 'customer' | 'supplier'.
  const party = /^(customer|supplier)-(.+)$/.exec(id)
  return party !== null && SOURCE.includes(`data-testid={\`\${kind}-${party[2]}\`}`)
}

function topicKeys(topic: HelpTopic): string[] {
  return [
    topic.titleKey,
    topic.summaryKey,
    ...topic.sections.flatMap((s) => [s.titleKey, ...s.stepKeys]),
    ...(topic.tipKeys ?? []),
    ...(topic.tour ?? []).flatMap((s) => [s.titleKey, s.bodyKey]),
  ]
}

const paramless = ROUTES.filter((r) => !r.parent).map((r) => r.key)
const allRouteKeys = new Set(ROUTES.map((r) => r.key))

describe('help topics', () => {
  it('every page in the app has a tutorial', () => {
    const covered = new Set(ALL_HELP_TOPICS.map((t) => t.route))
    expect(paramless.filter((k) => !covered.has(k))).toEqual([])
  })

  it('one topic per route, and only for real routes', () => {
    const routes = ALL_HELP_TOPICS.map((t) => t.route)
    expect(new Set(routes).size).toBe(routes.length)
    expect(routes.filter((r) => !allRouteKeys.has(r))).toEqual([])
  })

  it('every key exists in English and Indonesian', () => {
    const keys = [
      ...ALL_HELP_TOPICS.flatMap(topicKeys),
      ...SHELL_TOUR.flatMap((s) => [s.titleKey, s.bodyKey]),
    ]
    const missing = keys.flatMap((k) => [
      ...(MESSAGES.en[k] ? [] : [`en:${k}`]),
      ...(MESSAGES.id[k] ? [] : [`id:${k}`]),
    ])
    expect(missing).toEqual([])
  })

  it('every tour target is a data-testid that exists in the renderer', () => {
    const steps: TourStep[] = [...SHELL_TOUR, ...ALL_HELP_TOPICS.flatMap((t) => t.tour ?? [])]
    const extra = new Set(['getting-started-card', 'topbar-help-button'])
    const bad = steps
      .map((s) => s.target)
      .filter((id): id is string => !!id && !extra.has(id) && !testIdExists(id))
    expect(bad).toEqual([])
  })

  it('related links point at param-less routes', () => {
    const bad = ALL_HELP_TOPICS.flatMap((t) => t.related ?? []).filter(
      (r) => !paramless.includes(r)
    )
    expect(bad).toEqual([])
  })
})
