/**
 * Routes the optional modules' channels (`src/shared/ipc-modules`) to
 * their services. Called by `registerIpcHandlers` after Zod validation
 * and after the IPC guard (session and role). Electron-free.
 *
 * Every handler answers `{ ok: true, … }` or `{ ok: false, code,
 * message }`; a module error class carrying `code` maps straight
 * through, period-lock and ledger errors map to stable codes, anything
 * else is rethrown (a bug, not a user error).
 */
import {
  AccountInactiveError,
  AccountNotFoundError,
  PeriodClosedError,
} from '../accounting/service'
import {
  createAsset,
  disposeAsset,
  getAsset,
  listAssets,
  runDepreciation,
  updateAsset,
} from '../assets/service'
import {
  autoMatch,
  BankError,
  createCashAccount,
  deleteStatementLine,
  importStatement,
  listBookLines,
  listCashAccounts,
  listStatementLines,
  matchStatementLine,
  reconciliationSummary,
  recordFromStatement,
  unmatchStatementLine,
  updateCashAccount,
} from '../bank/service'
import { companiesHandlers } from '../companies/handler'
import {
  calculateThr,
  createEmployee,
  createLoan,
  createRun,
  deleteRun,
  getPayrollConfig,
  getPayrollScheme,
  getRun,
  listEmployees,
  listLoans,
  listRuns,
  postRun,
  setPayrollConfig,
  setPayrollScheme,
  updateEmployee,
  updateLine,
  voidLoan,
  voidRun,
} from '../payroll/service'
import { scannerStatus } from '../pos/scanner'
import {
  closeShift,
  currentShift,
  findItems,
  listShiftSales,
  listShifts,
  openShift,
  sell,
} from '../pos/service'
import {
  addChangeOrder,
  billDownPayment,
  budgetVsActual,
  deleteBudgetLine,
  deleteChangeOrder,
  listBudgetLines,
  listChangeOrders,
  saveBudgetLine,
} from '../projects/construction'
import {
  addExpense,
  billMilestone,
  billProgress,
  createProject,
  deleteTask,
  getProject,
  issueMaterial,
  linkDocument,
  listProjects,
  recordProjectWithholding,
  releaseRetention,
  saveTask,
  unlinkDocument,
  updateProject,
  voidCost,
} from '../projects/service'
import {
  billRetainer,
  billTime,
  deleteTime,
  listMembers,
  listTime,
  logTime,
  saveMember,
  unbilled,
} from '../projects/services'
import { regionHandlers } from '../region/handler'
import { taxesHandlers } from '../taxes/handler'
import { getUpdateStatus, installUpdate } from '../updater-status'
import { bomsHandlers } from './boms-handlers'
import { commerceHandlers } from './commerce-handlers'
import { crmHandlers } from './crm-handlers'
import { einvoiceHandlers } from './einvoice-handlers'
import { expensesHandlers } from './expenses-handlers'
import { filesHandlers } from './files-handler'
import { hrHandlers } from './hr-handlers'
import { landedCostsHandlers } from './landed-costs-handlers'
import { lotsHandlers } from './lots-handlers'
import { mailHandlers } from './mail-handlers'
import { offsiteHandlers } from './offsite-handler'
import { productionHandlers } from './production-handlers'
import { reorderHandlers } from './reorder-handlers'
import { workOrdersHandlers } from './work-orders-handlers'

export const NOT_MODULE_CHANNEL = Symbol('not-module-channel')

type Handler = (d: never) => unknown

/** Map a thrown error to the module error envelope (or rethrow). */
function toModuleError(err: unknown): { ok: false; code: string; message: string } {
  if (
    err instanceof Error &&
    'code' in err &&
    typeof (err as { code: unknown }).code === 'string'
  ) {
    const code = (err as { code: string }).code
    if (/^[A-Z][A-Z_]+$/.test(code)) return { ok: false, code, message: err.message }
  }
  if (err instanceof PeriodClosedError) {
    return { ok: false, code: 'PERIOD_CLOSED', message: err.message }
  }
  if (err instanceof AccountInactiveError || err instanceof AccountNotFoundError) {
    return { ok: false, code: 'ACCOUNT_INVALID', message: err.message }
  }
  throw err
}

function wrap<T>(fn: (d: T) => unknown): Handler {
  return ((d: T) => {
    try {
      return fn(d)
    } catch (err) {
      return toModuleError(err)
    }
  }) as Handler
}

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any

const HANDLERS: Readonly<Record<string, Handler>> = {
  // Async and self-enveloping (see offsite-handler.ts).
  ...(offsiteHandlers as unknown as Record<string, Handler>),
  ...(filesHandlers as unknown as Record<string, Handler>),
  ...(einvoiceHandlers(wrap) as unknown as Record<string, Handler>),
  ...(mailHandlers as unknown as Record<string, Handler>),
  ...(commerceHandlers(wrap) as unknown as Record<string, Handler>),
  ...(lotsHandlers(wrap) as unknown as Record<string, Handler>),
  ...(landedCostsHandlers(wrap) as unknown as Record<string, Handler>),
  ...(reorderHandlers(wrap) as unknown as Record<string, Handler>),
  ...(bomsHandlers(wrap) as unknown as Record<string, Handler>),
  ...(workOrdersHandlers(wrap) as unknown as Record<string, Handler>),
  ...(productionHandlers(wrap) as unknown as Record<string, Handler>),
  ...(crmHandlers(wrap) as unknown as Record<string, Handler>),
  ...(hrHandlers(wrap) as unknown as Record<string, Handler>),
  ...(expensesHandlers(wrap) as unknown as Record<string, Handler>),
  ...(regionHandlers(wrap) as unknown as Record<string, Handler>),
  ...(companiesHandlers(wrap) as unknown as Record<string, Handler>),
  ...(taxesHandlers(wrap) as unknown as Record<string, Handler>),
  // The payroll scheme: the generic engine's settings (TODO 9).
  'payroll:getScheme': wrap(() => ({ ok: true, ...getPayrollScheme() })),
  'payroll:setScheme': wrap((d: Req) => ({ ok: true, ...setPayrollScheme(d.scheme) })),
  // Updates (TODO 13): the module state read/install pair of design D11.
  'updates:getStatus': () => getUpdateStatus(),
  'updates:install': () => installUpdate(),
  'cashAccounts:list': wrap((d: Req) => ({
    ok: true,
    accounts: listCashAccounts({ includeInactive: d.includeInactive === true }),
  })),
  'cashAccounts:create': wrap((d: Req) => ({ ok: true, account: createCashAccount(d) })),
  'cashAccounts:update': wrap((d: Req) => ({ ok: true, account: updateCashAccount(d) })),
  'bank:importStatement': wrap((d: Req) => ({ ok: true, ...importStatement(d) })),
  'bank:listStatement': wrap((d: Req) => ({ ok: true, lines: listStatementLines(d) })),
  'bank:listBookLines': wrap((d: Req) => ({ ok: true, lines: listBookLines(d) })),
  'bank:autoMatch': wrap((d: Req) => ({ ok: true, ...autoMatch(d.accountId) })),
  'bank:match': wrap((d: Req) => {
    matchStatementLine(d)
    return { ok: true }
  }),
  'bank:unmatch': wrap((d: Req) => {
    unmatchStatementLine(d.statementLineId)
    return { ok: true }
  }),
  'bank:recordFromStatement': wrap((d: Req) => ({ ok: true, ...recordFromStatement(d) })),
  'bank:deleteStatementLine': wrap((d: Req) => {
    deleteStatementLine(d.statementLineId)
    return { ok: true }
  }),
  'bank:summary': wrap((d: Req) => ({ ok: true, summary: reconciliationSummary(d) })),
  'assets:list': wrap(() => ({ ok: true, assets: listAssets() })),
  'assets:get': wrap((d: Req) => ({ ok: true, asset: getAsset(d.id) })),
  'assets:create': wrap((d: Req) => ({ ok: true, asset: createAsset(d) })),
  'assets:update': wrap((d: Req) => ({ ok: true, asset: updateAsset(d) })),
  'assets:runDepreciation': wrap((d: Req) => ({ ok: true, ...runDepreciation(d) })),
  'assets:dispose': wrap((d: Req) => ({ ok: true, asset: disposeAsset(d) })),
  'pos:findItems': wrap((d: Req) => ({ ok: true, items: findItems(d) })),
  'pos:scannerStatus': wrap(async () => ({ ok: true, ...(await scannerStatus()) })),
  'pos:currentShift': wrap(() => ({ ok: true, shift: currentShift() })),
  'pos:listShifts': wrap((d: Req) => ({ ok: true, shifts: listShifts(d) })),
  'pos:openShift': wrap((d: Req) => ({ ok: true, shift: openShift(d) })),
  'pos:closeShift': wrap((d: Req) => ({ ok: true, shift: closeShift(d) })),
  'pos:sell': wrap((d: Req) => ({ ok: true, ...sell(d) })),
  'pos:listShiftSales': wrap((d: Req) => ({ ok: true, sales: listShiftSales(d.shiftId) })),
  'projects:list': wrap((d: Req) => ({ ok: true, projects: listProjects(d) })),
  'projects:get': wrap((d: Req) => ({ ok: true, project: getProject(d.id) })),
  'projects:create': wrap((d: Req) => ({ ok: true, project: createProject(d) })),
  'projects:update': wrap((d: Req) => ({ ok: true, project: updateProject(d) })),
  'projects:linkDocument': wrap((d: Req) => {
    linkDocument(d)
    return { ok: true }
  }),
  'projects:unlinkDocument': wrap((d: Req) => {
    unlinkDocument(d)
    return { ok: true }
  }),
  'projects:billProgress': wrap((d: Req) => ({ ok: true, billing: billProgress(d) })),
  'projects:releaseRetention': wrap((d: Req) => ({ ok: true, billing: releaseRetention(d) })),
  'projects:saveTask': wrap((d: Req) => ({ ok: true, task: saveTask(d) })),
  'projects:deleteTask': wrap((d: Req) => {
    deleteTask(d)
    return { ok: true }
  }),
  'projects:billMilestone': wrap((d: Req) => ({ ok: true, billing: billMilestone(d) })),
  'projects:addExpense': wrap((d: Req) => ({ ok: true, cost: addExpense(d) })),
  'projects:issueMaterial': wrap((d: Req) => ({ ok: true, cost: issueMaterial(d) })),
  'projects:voidCost': wrap((d: Req) => {
    voidCost(d)
    return { ok: true }
  }),
  'projects:recordWithholding': wrap((d: Req) => {
    try {
      recordProjectWithholding(d)
    } catch (err) {
      // Sales errors (not posted, over the open balance) carry no code.
      if (err instanceof Error && !('code' in err)) {
        return { ok: false, code: 'PROJECT_CONFLICT', message: err.message }
      }
      throw err
    }
    return { ok: true }
  }),
  'services:get': wrap((d: Req) => ({
    ok: true,
    members: listMembers(d.projectId),
    time: listTime(d.projectId),
    unbilled: unbilled(d.projectId),
  })),
  'services:saveMember': wrap((d: Req) => ({ ok: true, member: saveMember(d) })),
  'services:logTime': wrap((d: Req) => ({ ok: true, entry: logTime(d) })),
  'services:deleteTime': wrap((d: Req) => {
    deleteTime(d)
    return { ok: true }
  }),
  'services:billTime': wrap((d: Req) => ({ ok: true, billing: billTime(d) })),
  'services:billRetainer': wrap((d: Req) => ({ ok: true, billing: billRetainer(d) })),
  'construction:get': wrap((d: Req) => ({
    ok: true,
    budgetLines: listBudgetLines(d.projectId),
    budget: budgetVsActual(d.projectId),
    changeOrders: listChangeOrders(d.projectId),
  })),
  'construction:saveBudgetLine': wrap((d: Req) => ({ ok: true, line: saveBudgetLine(d) })),
  'construction:deleteBudgetLine': wrap((d: Req) => {
    deleteBudgetLine(d)
    return { ok: true }
  }),
  'construction:addChangeOrder': wrap((d: Req) => ({ ok: true, changeOrder: addChangeOrder(d) })),
  'construction:deleteChangeOrder': wrap((d: Req) => {
    deleteChangeOrder(d)
    return { ok: true }
  }),
  'construction:billDownPayment': wrap((d: Req) => ({ ok: true, billing: billDownPayment(d) })),
  'payroll:listEmployees': wrap(() => ({ ok: true, employees: listEmployees() })),
  'payroll:createEmployee': wrap((d: Req) => ({ ok: true, employee: createEmployee(d) })),
  'payroll:updateEmployee': wrap((d: Req) => ({ ok: true, employee: updateEmployee(d) })),
  'payroll:listRuns': wrap(() => ({ ok: true, runs: listRuns() })),
  'payroll:getRun': wrap((d: Req) => ({ ok: true, run: getRun(d.id) })),
  'payroll:createRun': wrap((d: Req) => ({ ok: true, run: createRun(d) })),
  'payroll:updateLine': wrap((d: Req) => ({ ok: true, run: updateLine(d) })),
  'payroll:deleteRun': wrap((d: Req) => {
    deleteRun(d.id)
    return { ok: true }
  }),
  'payroll:postRun': wrap((d: Req) => ({ ok: true, run: postRun(d) })),
  'payroll:voidRun': wrap((d: Req) => ({ ok: true, run: voidRun(d.id) })),
  'payroll:calculateThr': wrap((d: Req) => ({ ok: true, run: calculateThr(d) })),
  'payroll:listLoans': wrap((d: Req) => ({ ok: true, loans: listLoans(d.employeeId) })),
  'payroll:createLoan': wrap((d: Req) => ({ ok: true, loan: createLoan(d) })),
  'payroll:voidLoan': wrap((d: Req) => {
    voidLoan(d.id)
    return { ok: true }
  }),
  'payroll:getConfig': wrap(() => ({ ok: true, config: getPayrollConfig() })),
  'payroll:setConfig': wrap((d: Req) => ({ ok: true, config: setPayrollConfig(d) })),
}

export function routeModuleChannel(
  channel: string,
  data: unknown
): unknown | typeof NOT_MODULE_CHANNEL {
  const handler = HANDLERS[channel]
  if (!handler) return NOT_MODULE_CHANNEL
  return handler(data as never)
}

/** Channels with a handler (tests check every module channel is routed). */
export function routedModuleChannels(): string[] {
  return Object.keys(HANDLERS)
}

export { BankError }
