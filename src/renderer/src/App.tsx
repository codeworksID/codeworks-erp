/**
 * App — renderer entry point shown by main.tsx.
 *
 * Composition order:
 *   LocaleProvider  — i18n (must wrap everything that calls useT/useLocale)
 *     AuthProvider  — session + lock state (todo 25)
 *       ToastRoot   — toast host
 *         AuthGate  — splash / login / lock / shell dispatch
 *
 * AuthGate branches on `useAuth()`:
 *   - status 'loading'     → splash
 *   - status 'anonymous'   → LoginPage (no sidebar, no shell)
 *   - authenticated+locked → shell + LockScreen overlay
 *   - authenticated        → AppShell (user + onLogout wired)
 */
import { AuthProvider, useAuth } from '@renderer/auth/AuthContext'
import { BrandMark } from '@renderer/components/BrandMark'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ConfirmHost } from '@renderer/components/ui/confirm-host'
import { ToastRoot } from '@renderer/components/ui/toast'
import { LocaleProvider, useT } from '@renderer/i18n/LocaleProvider'
import { AppShell } from '@renderer/layouts/AppShell'
import { LockScreen } from '@renderer/pages/auth/LockScreen'
import { LoginPage } from '@renderer/pages/auth/LoginPage'
import { SetupPage } from '@renderer/pages/auth/SetupPage'
import { RouteProvider } from '@renderer/router'
import { ModulesProvider } from '@renderer/state/Modules'
import { RegionProvider } from '@renderer/state/Region'

/** While the app opens: the mark is drawn, then its name, then a line that runs until ready. */
function Splash() {
  const t = useT()
  return (
    <div className="flex h-screen items-center justify-center bg-background">
      <div
        data-testid="auth-splash"
        role="status"
        aria-busy="true"
        className="flex flex-col items-center text-center"
      >
        <BrandMark className="size-16" booting />
        {/* A quick start is over before these show. */}
        <p className="settle mt-5 text-lg font-semibold tracking-tight [--i:8]">{t('app.title')}</p>
        <p className="settle mt-0.5 text-sm text-muted-foreground [--i:10]">{t('shell.opening')}</p>
        <div className="settle mt-6 h-0.5 w-40 overflow-hidden rounded-full bg-muted [--i:10]">
          <div className="boot-line h-full w-2/5 rounded-full bg-primary" />
        </div>
      </div>
    </div>
  )
}

function AuthGate() {
  const { user, status, isLocked, logout, setupRegionPending } = useAuth()

  if (status === 'loading') {
    return <Splash />
  }

  if (status === 'authenticated' && user?.role === 'admin' && setupRegionPending) {
    return (
      <RouteProvider>
        <SetupPage />
      </RouteProvider>
    )
  }

  if (status === 'anonymous' || user === null) {
    // RouteProvider wraps the login page (it navigates to the dashboard
    // after a successful sign-in).
    return (
      <RouteProvider>
        <LoginPage />
      </RouteProvider>
    )
  }

  return (
    <>
      {/* Signed in: the module choice and the region can be read now. */}
      <RegionProvider>
        <ModulesProvider>
          <AppShell user={user} onLogout={() => void logout()} />
        </ModulesProvider>
      </RegionProvider>
      {isLocked && <LockScreen />}
    </>
  )
}

export default function App() {
  return (
    <ErrorBoundary>
      <LocaleProvider>
        <AuthProvider>
          <ToastRoot>
            <AuthGate />
            <ConfirmHost />
          </ToastRoot>
        </AuthProvider>
      </LocaleProvider>
    </ErrorBoundary>
  )
}
