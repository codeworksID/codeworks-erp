import { AlertTriangle } from 'lucide-react'

/** The banner a tab shows when its data could not be read. */
export function ErrorNotice({ message, testId }: { message: string; testId?: string }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
      data-testid={testId}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{message}</span>
    </div>
  )
}
