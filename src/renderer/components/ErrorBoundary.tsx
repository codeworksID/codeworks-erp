import { MESSAGES } from '@renderer/i18n/catalog'
import {
  DEFAULT_LOCALE,
  isLocale,
  LOCALE_STORAGE_KEY,
  type Locale,
  translate,
} from '@renderer/i18n/LocaleProvider'
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from './ui/button'

/**
 * The boundary wraps `LocaleProvider` (see App.tsx) so it can catch errors
 * thrown by the provider itself — which means it cannot use `useT()`.
 * Instead it reads the persisted locale choice at render time and looks
 * strings up straight from the merged catalog.
 */
function boundaryT(key: string): string {
  let locale: Locale = DEFAULT_LOCALE
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (isLocale(raw)) locale = raw
  } catch {
    // Storage unavailable — fall back to the default locale.
  }
  return translate(MESSAGES[locale], locale, key)
}

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
  error: Error | null
  errorInfo: ErrorInfo | null
}

export class ErrorBoundary extends Component<Props, State> {
  public override state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
  }

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, errorInfo: null }
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[ErrorBoundary caught error]:', error, errorInfo)
    this.setState({ error, errorInfo })
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null })
  }

  private handleReload = () => {
    window.location.reload()
  }

  public override render() {
    if (this.state.hasError) {
      const t = boundaryT
      return (
        <div className="flex min-h-screen w-full items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
          <div className="w-full max-w-lg rounded-2xl border border-border/80 bg-card p-8 shadow-xl shadow-slate-200/50 dark:shadow-none text-card-foreground">
            <div className="flex items-center gap-3 text-destructive mb-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-600 dark:bg-red-950/50 dark:text-red-400">
                <AlertTriangle className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-xl font-bold tracking-tight">{t('ui.errorBoundary.title')}</h2>
                <p className="text-sm text-muted-foreground">{t('ui.errorBoundary.subtitle')}</p>
              </div>
            </div>

            <p className="text-sm text-muted-foreground mb-4">{t('ui.errorBoundary.body')}</p>

            {this.state.error && (
              <div className="mb-6 rounded-lg bg-muted/60 border border-border/60 p-3 text-xs font-mono text-muted-foreground overflow-x-auto max-h-36">
                <div className="font-semibold text-destructive mb-1">
                  {this.state.error.name}: {this.state.error.message}
                </div>
                {this.state.error.stack && (
                  <pre className="text-[0.6875rem] leading-relaxed opacity-75">
                    {this.state.error.stack.split('\n').slice(0, 5).join('\n')}
                  </pre>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-3">
              <Button type="button" variant="outline" onClick={this.handleReset} className="gap-2">
                <RotateCcw className="h-4 w-4" />
                {t('ui.errorBoundary.retry')}
              </Button>
              <Button
                type="button"
                onClick={this.handleReload}
                className="gap-2 bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm shadow-blue-500/25"
              >
                <RefreshCw className="h-4 w-4" />
                {t('ui.errorBoundary.reload')}
              </Button>
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
