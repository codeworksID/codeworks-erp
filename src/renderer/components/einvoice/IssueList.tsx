/**
 * IssueList — e-invoice rule results: rule id, field and a translated
 * message. Errors are red, warnings amber.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import type { ChannelTypes } from '@shared/ipc'
import { CircleX, TriangleAlert } from 'lucide-react'

export type EinvoiceIssue = Extract<
  ChannelTypes<'einvoice:validate'>['response'],
  { ok: true }
>['issues'][number]

type T = ReturnType<typeof useT>

/** The part of a message that names a unit, category or reason code. */
const DETAIL = /^(?:Unit "(.*)" has|Tax category (\S+) cannot|Exemption reason code (\S+) is)/

/** Translated rule text; a rule without a translation keeps the engine's message. */
export function issueText(t: T, issue: EinvoiceIssue): string {
  const match = DETAIL.exec(issue.message)
  const detail = match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
  for (const key of [`einvoice.rule.${issue.rule}.${issue.field}`, `einvoice.rule.${issue.rule}`]) {
    const text = t(key, { detail })
    if (text !== key) return text
  }
  return issue.message
}

export function IssueList({ issues }: { issues: readonly EinvoiceIssue[] }) {
  const t = useT()
  if (issues.length === 0) return null
  return (
    <ul
      className="max-h-64 divide-y overflow-auto rounded-md border text-sm"
      data-testid="einvoice-issues"
    >
      {issues.map((issue) => {
        const error = issue.severity === 'error'
        const Icon = error ? CircleX : TriangleAlert
        return (
          <li
            key={`${issue.rule}-${issue.field}-${issue.message}`}
            className="flex items-start gap-2 px-3 py-2"
            data-testid={`einvoice-issue-${issue.rule}`}
          >
            <Icon
              className={cn(
                'mt-0.5 h-4 w-4 shrink-0',
                error ? 'text-destructive' : 'text-amber-700 dark:text-amber-400'
              )}
              aria-label={t(error ? 'einvoice.issue.error' : 'einvoice.issue.warning')}
            />
            <div className="min-w-0">
              <p>{issueText(t, issue)}</p>
              <p className="font-mono text-[0.6875rem] text-muted-foreground">
                {issue.rule} · {issue.field}
              </p>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
