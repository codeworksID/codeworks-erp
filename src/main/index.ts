/**
 * ERP Desktop — main-process entry.
 * Recently deleted IPC channels registered.
 *
 * Boot order is deterministic and intentional — each step prepares the
 * ground for the next:
 *
 *   1. Configure the rotating log (so the next steps can write here).
 *   2. Register the Content-Security-Policy (so the renderer is
 *      locked down before any page loads).
 *   3. Register the IPC handlers (so the renderer can call into main
 *      the moment it boots).
 *   4. Wait for `app.whenReady`, then open the singleton SQLite DB,
 *      apply migrations, and create the BrowserWindow.
 *   4b. (unpackaged builds only) seed the dev accounts `admin/admin` +
 *      `user/user` so dev + the Playwright first-boot smoke (todo 36)
 *      have credentials. Never runs in a packaged build — production
 *      installs create their first admin on the first-run setup screen.
 *   5. On darwin, re-create the window when the dock icon is clicked.
 *   6. On non-darwin, quit when the last window closes.
 *   7. Close the DB cleanly on `before-quit`.
 *
 * CSP and IPC registration both happen BEFORE the window opens, so
 * there is no window of time where the renderer can ship without the
 * security triad active. The DB opens AFTER `whenReady` because
 * `app.getPath('userData')` only resolves once Electron is ready.
 */
import { join } from 'node:path'
import { app, BrowserWindow, dialog, safeStorage } from 'electron'
import { seedChartOfAccounts } from './accounting/service'
import { configurePeppers, loadOrCreateInstallPepper } from './auth/pepper'
import { createUser } from './auth/service'
import {
  performRestore,
  RESTORE_PENDING_FILENAME,
  readRestorePending,
  recordPendingRestoreAudit,
} from './backup/restore'
import { startBackupScheduler } from './backup/scheduler'
import { backupBeforeMigrations, readMigrationJournal } from './backup/snapshot'
import { runInCompany } from './db/company-context'
import { companyIds, ensureHomeCompany, isCompanyAvailable } from './db/company-pool'
import { applyMigrations, closeDb, getDb, initDb } from './db/connection'
import { seedCurrencies } from './db/seed'
import { setFxHttpGet } from './fx/rates'
import { registerIpcHandlers } from './ipc'
import { setFileSaver } from './ipc/files-handler'
import { copyAfterSnapshot, setOffsiteSafeStorage } from './ipc/offsite-handler'
import { isPathInsideBackups } from './ipc/restore-handler'
import { configureMainLog, getResolvedLogPath, log } from './log'
import { createSmtpTransport } from './mail/smtp'
import { setMailPdfRenderer, setMailSafeStorage, setMailTransport } from './mail/transport'
import { runDueRecurringInvoices } from './recurring/service'
import { ensureRegion } from './region/service'
import { renderHtmlToPdfBytes } from './reports/pdf'
import { chromiumLang, readUiLocale } from './ui-locale'
import { initUpdater, UPDATER_STATUS_CHANNEL } from './updater'
import { createMainWindow, installAppWideGuards, registerContentSecurityPolicy } from './window'

// 0a. End-to-end test hooks (plan todo 36).
//
// `ERP_USER_DATA_DIR` (userData override) and the dev-user seed are
// honoured ONLY in unpackaged builds: a packaged app ignores them, so an
// environment variable can never redirect a customer's data directory or
// plant known credentials.
if (!app.isPackaged && process.env.ERP_USER_DATA_DIR !== undefined) {
  app.setPath('userData', process.env.ERP_USER_DATA_DIR)
  log.info('boot: e2e userData dir override', { path: process.env.ERP_USER_DATA_DIR })
}

// 1. Logging first — every subsequent step writes through this logger.
configureMainLog({ userDataDir: app.getPath('userData') })
log.info('boot: starting ERP desktop main process', {
  electron: process.versions.electron,
  node: process.versions.node,
  platform: process.platform,
})

// 2. Lock down the renderer with CSP before any HTML ships.
const cspHeader = registerContentSecurityPolicy()
log.info('boot: CSP registered', { csp: cspHeader })

// 3. IPC handlers — registered synchronously and idempotently.
const registeredChannels = registerIpcHandlers()
setOffsiteSafeStorage(safeStorage)
setMailTransport(createSmtpTransport())
setMailSafeStorage(safeStorage)
setMailPdfRenderer(renderHtmlToPdfBytes)
setFileSaver((options) => {
  const win = BrowserWindow.getFocusedWindow()
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
}, app.getPath('downloads'))
// FX refresh (design D10): the core never fetches by itself. Hand it the
// provider GET with a 10 s deadline and a 1 MiB body ceiling; `fx:refresh`
// is the only caller, and nothing here runs on a timer.
setFxHttpGet(async (url) => {
  const answer = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  const body = await answer.text()
  if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) {
    throw new Error('response body exceeds 1 MiB')
  }
  return { status: answer.status, body }
})
log.info('boot: IPC handlers registered', { channels: registeredChannels })

// 4. Wait for Electron's ready event, then open the DB and the window.
// Native <input type=date> pickers follow Chromium's UI language: match the
// app's own language, saved by the renderer (see chromiumLang).
app.commandLine.appendSwitch('lang', chromiumLang(readUiLocale(app.getPath('userData'))))

app
  .whenReady()
  .then(async () => {
    // Process-wide webContents / permission / menu guards — before any
    // window exists.
    installAppWideGuards()

    // Resolve the singleton SQLite DB path under userData.
    const dbPath = join(app.getPath('userData'), 'erp.db')

    // RESTORE CHECK (plan todo 28) — must run BEFORE initDb so the atomic
    // swap happens with NO better-sqlite3 handle open. If a restore was
    // requested last session, perform it now; the outcome is written to
    // restore-last-result.json for the renderer banner.
    // Packaged: `resources/drizzle` (electron-builder extraResources);
    // dev: `<app root>/drizzle`. Never cwd-relative.
    const migrationsDir = app.isPackaged
      ? join(process.resourcesPath, 'drizzle')
      : join(app.getAppPath(), 'drizzle')

    const pendingFile = join(app.getPath('userData'), RESTORE_PENDING_FILENAME)
    const pending = await readRestorePending(pendingFile)
    const backupsDir = join(app.getPath('userData'), 'backups')
    if (pending && !isPathInsideBackups(backupsDir, pending.snapshotPath)) {
      // Defense in depth: only snapshots inside userData/backups are ever
      // restored, even if the marker file was tampered with.
      log.warn('boot: ignoring restore marker outside the backups dir')
    } else if (pending) {
      const result = await performRestore({
        snapshotPath: pending.snapshotPath,
        pendingFile,
        dbPath,
        extractDir: join(app.getPath('userData'), 'restore-extract'),
        // Refuse snapshots taken by a newer app version (unknown schema).
        latestMigrationMillis: () =>
          Math.max(0, ...readMigrationJournal(migrationsDir).map((e) => e.when)),
      })
      if (result.ok) {
        log.info('boot: restore performed', { restoredDbPath: result.restoredDbPath })
      } else {
        log.warn('boot: restore failed', { reason: result.reason })
      }
    }

    initDb(dbPath)
    log.info('boot: DB initialized', { path: dbPath })

    // Per-install argon2 pepper (safeStorage-encrypted in userData). Any
    // failure here is fatal: a packaged build must never fall back to the
    // public legacy pepper for new hashes.
    configurePeppers(
      loadOrCreateInstallPepper({
        userDataPath: app.getPath('userData'),
        safeStorage,
        onWarn: (message) => log.warn(`boot: ${message}`),
      })
    )
    log.info('boot: auth pepper configured')

    // Safety copy before any pending migration touches customer data. If
    // the copy fails we refuse to migrate rather than risk the only copy.
    const preMigrate = await backupBeforeMigrations(getDb(), app.getPath('userData'), migrationsDir)
    if (!preMigrate.ok) {
      throw new Error(`pre-migration backup failed: ${preMigrate.reason}`)
    }
    if (preMigrate.path) {
      log.info('boot: pre-migration backup written', { path: preMigrate.path })
    }

    // Apply pending migrations. Drizzle records applied hashes in
    // `__drizzle_migrations` so this is a no-op after the first boot.
    applyMigrations(getDb(), migrationsDir)
    log.info('boot: migrations applied', { dir: migrationsDir })

    // A restore swapped the DB last boot: record it in the RESTORED audit
    // log (the pre-restore DB that held the request is gone).
    const restoreAudit = recordPendingRestoreAudit(getDb(), app.getPath('userData'))
    if (restoreAudit.recorded) log.info('boot: restore audit recorded')

    // Idempotent first-run seed of the currency dictionary (USD + IDR).
    // No-op after the first boot.
    seedCurrencies(getDb())
    log.info('boot: currencies seeded')

    // Idempotent first-run seed of the chart of accounts (Indonesian
    // SAK + generic). 10 rows on a fresh DB, 0 after. The admin can
    // rename / restyle; the AR/AP aging views will fall back to a
    // name-pattern search if the seeded codes are renumbered.
    seedChartOfAccounts(getDb())
    log.info('boot: chart of accounts seeded')

    // 4b. Development & E2E seed hook — unpackaged builds ONLY. Ensures the
    // default dev accounts (admin/admin and user/user) exist. Set
    // `ERP_DEV_NO_SEED=1` to exercise the first-run setup screen in dev.
    const shouldSeedDevUsers = !app.isPackaged && process.env.ERP_DEV_NO_SEED !== '1'
    if (shouldSeedDevUsers) {
      const db = getDb()
      const adminUser = db.prepare('SELECT id FROM users WHERE username = ?').get('admin')
      if (!adminUser) {
        await createUser(
          { username: 'admin', password: 'admin', role: 'admin' },
          { type: 2, memoryCost: 1024, timeCost: 2, parallelism: 1 }
        )
        log.info('boot: default admin user seeded', { username: 'admin' })
      }
      const staffUser = db.prepare('SELECT id FROM users WHERE username = ?').get('user')
      if (!staffUser) {
        await createUser(
          { username: 'user', password: 'user', role: 'user' },
          { type: 2, memoryCost: 1024, timeCost: 2, parallelism: 1 }
        )
        log.info('boot: default staff user seeded', { username: 'user' })
      }

      // Demo business data (suppliers, customers, items, ~6 months of
      // purchasing/sales/payments/journals). Once per DB; opt out with
      // `ERP_DEV_NO_DEMO=1`. The module is imported lazily so packaged
      // builds never even load it.
      if (process.env.ERP_DEV_NO_DEMO !== '1') {
        try {
          const { seedDemoData } = await import('./db/demo-seed')
          const admin = db.prepare('SELECT id FROM users WHERE username = ?').get('admin') as
            | { id: string }
            | undefined
          const result = seedDemoData(db, admin?.id ?? null)
          if (result.seeded) log.info('boot: demo data seeded', result.counts ?? {})
        } catch (err) {
          // Never block the dev boot on demo data; the transaction rolled back.
          log.warn('boot: demo data seed failed', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    // Boot upgrade (design D2): an existing database with users gets the ID
    // region when none is configured. Fresh installs stay unconfigured.
    ensureRegion(getDb(), Math.floor(Date.now() / 1000))
    log.info('boot: region ensured')

    // Several companies (plan multi-company, D12): the home file is
    // company 1. Open every other company now, so its pre-migration copy,
    // migrations and starter accounts happen at start-up like the home's.
    ensureHomeCompany()
    const openCompanies = [1]
    for (const id of companyIds()) {
      if (!isCompanyAvailable(id)) {
        log.warn('boot: company file unavailable', { company: id })
        continue
      }
      runInCompany(id, () => seedChartOfAccounts(getDb()))
      openCompanies.push(id)
    }
    log.info('boot: companies opened', { count: openCompanies.length })

    createMainWindow()
    log.info('boot: main window created')

    // Recurring invoice templates: create DRAFT invoices for every
    // template that fell due since the last boot. Never blocks boot.
    for (const company of openCompanies) {
      try {
        const recurring = runInCompany(company, () => runDueRecurringInvoices())
        if (recurring.created.length > 0 || recurring.errors.length > 0) {
          log.info('boot: recurring invoices processed', {
            company,
            created: recurring.created.length,
            errors: recurring.errors.length,
          })
        }
      } catch (err) {
        log.warn('boot: recurring invoices failed', {
          company,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Auto-updater (plan todo 33). Wires electron-updater@6 to GitHub
    // Releases with strict signature verification, env-gated staged
    // rollout, and a minimal `updater:status` IPC push to the renderer.
    // The call is fire-and-forget — it never blocks boot. When the env
    // is missing (dev, smoke CI) the updater is a no-op. See
    // `src/main/updater.ts` for the full contract.
    const updaterResult = initUpdater({
      sendToRenderer: (channel, payload) => {
        // Forward only the updater channel; any future channel name
        // collision is caught here at boot rather than silently
        // shipping to the renderer.
        if (channel !== UPDATER_STATUS_CHANNEL) {
          log.warn('updater: unexpected channel', { channel })
          return
        }
        const wins = BrowserWindow.getAllWindows()
        const target = wins[0]
        if (target === undefined) {
          return
        }
        target.webContents.send(channel, payload)
      },
    })
    log.info('boot: updater initialized', {
      configured: updaterResult.configured,
      stagedRolloutSkipped: updaterResult.stagedRolloutSkipped,
      owner: updaterResult.owner,
      repo: updaterResult.repo,
    })

    // Nightly auto-backup (todo 27): snapshot + 7-generation rotation at
    // 03:00 local. Stopped on before-quit alongside the DB close.
    const backupScheduler = startBackupScheduler({
      getDb,
      destDir: join(app.getPath('userData'), 'backups'),
      hour: 3,
      onError: (err) => log.warn('boot: nightly backup failed', { error: String(err) }),
      // Encrypted copy to the user's off-site (Google Drive / OneDrive) folder.
      afterSnapshot: async (zip) => {
        await copyAfterSnapshot(zip)
      },
    })
    app.on('before-quit', () => backupScheduler.stop())
    log.info('boot: nightly backup scheduler armed (03:00 local)')

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow()
      }
    })
  })
  .catch((err) => {
    log.error('boot: fatal error during whenReady', err)
    // Never leave a half-booted app running (no DB / no migrations).
    const logPath = getResolvedLogPath() ?? ''
    dialog.showErrorBox(
      'CodeWorks ERP failed to start',
      `The application could not start: ${err instanceof Error ? err.message : String(err)}` +
        (logPath ? `\n\nDetails were written to:\n${logPath}` : '')
    )
    app.exit(1)
  })

// 5. Non-darwin platforms quit when the last window closes. macOS
//    keeps the app alive so the dock icon can re-open the window.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    log.info('boot: all windows closed, quitting')
    app.quit()
  }
})

// 6. Close the DB cleanly before the process exits. `before-quit`
//    fires once per shutdown regardless of which path led to the quit
//    (window-all-closed, app.quit(), Cmd+Q, etc.). `closeDb` is
//    idempotent so a stray second call is safe.
app.on('before-quit', () => {
  closeDb()
  log.info('boot: DB closed')
})
