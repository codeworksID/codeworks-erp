/**
 * Who may call which channel. `npm run gen:channels` copies these rules into
 * the manifest the Rust core enforces, so the admin list is frozen here: a
 * change to it has to be made twice, on purpose.
 */
import { describe, expect, it } from 'vitest'
import { policyFor } from '../src/shared/channel-policy'
import { ipcChannels } from '../src/shared/ipc'

const PUBLIC_CHANNELS = [
  'app:healthcheck',
  'app:setUiLocale',
  'auth:autoLogin',
  'auth:createInitialAdmin',
  'auth:getMode',
  'auth:lock',
  'auth:login',
  'auth:logout',
  'auth:needsSetup',
  'auth:resetWithRecoveryCode',
  'auth:validateSession',
]

const ADMIN_CHANNELS = [
  'accounting:closePeriod',
  'accounting:getClosedPeriod',
  'assets:dispose',
  'assets:runDepreciation',
  'attendance:delete',
  'attendance:importPunches',
  'attendance:monthlyReport',
  'attendance:save',
  'audit:entities',
  'audit:list',
  'auth:createRecoveryCode',
  'auth:getRecoveryStatus',
  'backup:createNow',
  'backup:list',
  'backup:prune',
  'cashAccounts:create',
  'cashAccounts:update',
  'companies:create',
  'companies:removeMember',
  'companies:rename',
  'company:update',
  'crm:saveStages',
  'currencies:setActive',
  'einvoice:setConfig',
  'expenses:decideClaim',
  'expenses:issueAdvance',
  'expenses:payClaim',
  'expenses:returnAdvance',
  'expenses:saveCategory',
  'expenses:voidAdvance',
  'expenses:voidClaim',
  'fx:setRate',
  'hr:getConfig',
  'hr:listEmployeeLinks',
  'hr:setConfig',
  'hr:setEmployeeUser',
  'import:run',
  'leave:decideRequest',
  'leave:saveTypes',
  'leave:setEntitlement',
  'mail:getSettings',
  'mail:setSettings',
  'mail:test',
  'offsite:configure',
  'offsite:copyNow',
  'offsite:disable',
  'offsite:getStatus',
  'offsite:pickBackupFile',
  'offsite:pickFolder',
  'offsite:restoreFromFile',
  'payroll:calculateThr',
  'payroll:createEmployee',
  'payroll:createLoan',
  'payroll:createRun',
  'payroll:deleteRun',
  'payroll:getConfig',
  'payroll:getRun',
  'payroll:getScheme',
  'payroll:listEmployees',
  'payroll:listLoans',
  'payroll:listRuns',
  'payroll:postRun',
  'payroll:setConfig',
  'payroll:setScheme',
  'payroll:updateEmployee',
  'payroll:updateLine',
  'payroll:voidLoan',
  'payroll:voidRun',
  'purchaseRequests:approve',
  'purchaseRequests:reject',
  'purchaseRequests:setConfig',
  'region:apply',
  'restore:lastResult',
  'restore:listPending',
  'restore:request',
  'sequences:update',
  'support:generateBundle',
  'taxes:save',
  'taxes:setDefaults',
  'trash:list',
  'trash:restore',
  'updates:install',
  'users:create',
  'users:list',
  'users:resetPassword',
  'users:update',
]

describe('channel policy table', () => {
  it('classifies channels deliberately and fails closed for unknown ones', () => {
    expect(policyFor('backup:somethingNew')).toBe('admin')
    expect(policyFor('accounting:somePeriodThing')).toBe('admin')
    expect(policyFor('sales:listInvoices')).toBe('authenticated')
    expect(policyFor('totally:unknown')).toBe('authenticated')
  })

  it('has exactly these public and admin channels', () => {
    const having = (policy: string) =>
      Object.keys(ipcChannels)
        .filter((c) => policyFor(c) === policy)
        .sort()
    expect(having('public')).toEqual(PUBLIC_CHANNELS)
    expect(having('admin')).toEqual(ADMIN_CHANNELS)
  })
})
