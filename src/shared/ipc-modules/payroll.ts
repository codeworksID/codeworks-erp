/**
 * IPC channels: Payroll (`payroll:`).
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])
const whole = z.string().regex(/^\d+(\.\d+)?$/)
const epoch = z.number().int().nonnegative()
const ptkp = z.enum(['TK/0', 'TK/1', 'TK/2', 'TK/3', 'K/0', 'K/1', 'K/2', 'K/3'])
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const allowanceKind = z.enum(['fixed', 'daily'])
const allowanceSchema = z.object({
  name: z.string().min(1).max(80),
  amount: whole,
  kind: allowanceKind,
})

// Generic payroll scheme (design D7): money and rates stay decimal strings.
const schemeDecimal = z.string().regex(/^\d{1,15}(\.\d{1,10})?$/)
const schemePositive = schemeDecimal.refine((value) => Number(value) > 0, {
  message: 'must be greater than zero',
})
const schemeRate = schemeDecimal.refine((value) => Number(value) <= 100, {
  message: 'must be at most 100',
})
const schemeItemSchema = z.object({
  code: z.string().regex(/^[A-Z0-9_]{1,20}$/),
  name: z.string().min(1).max(80),
  kind: z.enum(['earning', 'deduction', 'employer']),
  calc: z.enum(['percent', 'fixed']),
  rate: schemeRate.nullable(),
  amount: schemeDecimal.nullable(),
  base: z.enum(['wage', 'gross']),
  cap: schemeDecimal.nullable(),
  preTax: z.boolean(),
})
const schemeBracketSchema = z.object({
  upTo: schemeDecimal.nullable(),
  rate: schemeRate,
})

/** One generic payroll scheme, stored under the `payroll.scheme` setting. */
export const payrollSchemeSchema = z.object({
  items: z.array(schemeItemSchema).max(30),
  incomeTax: z.object({
    annualize: z.boolean(),
    brackets: z.array(schemeBracketSchema).max(20),
  }),
  workDaysPerMonth: schemePositive,
  overtimeDivisor: schemePositive,
  overtimeMultiplier: schemeDecimal,
  restdayMultiplier: schemeDecimal,
})
export type PayrollScheme = z.infer<typeof payrollSchemeSchema>

export const employeeSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  nik: z.string().nullable(),
  npwp: z.string().nullable(),
  ptkpStatus: ptkp,
  position: z.string().nullable(),
  joinDate: z.number().int().nullable(),
  endDate: z.number().int().nullable(),
  baseSalary: z.string(),
  fixedAllowance: z.string(),
  bpjsKesehatan: z.boolean(),
  bpjsKetenagakerjaan: z.boolean(),
  bankName: z.string().nullable(),
  bankAccount: z.string().nullable(),
  isActive: z.boolean(),
  overtimeEligible: z.boolean(),
  annualLeave: z.string(),
  allowances: z.array(allowanceSchema),
  leaveTaken: z.string(),
  loanOutstanding: z.string(),
})
export type EmployeeInfo = z.infer<typeof employeeSchema>

export const employeeLoanSchema = z.object({
  id: z.string(),
  employeeId: z.string(),
  employeeName: z.string(),
  date: z.number().int(),
  amount: z.string(),
  installment: z.string(),
  note: z.string().nullable(),
  repaid: z.string(),
  outstanding: z.string(),
  voided: z.boolean(),
})
export type EmployeeLoanInfo = z.infer<typeof employeeLoanSchema>

export const payrollLineSchema = z.object({
  id: z.string(),
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  ptkpStatus: ptkp,
  salary: z.string(),
  allowance: z.string(),
  overtime: z.string(),
  bonus: z.string(),
  thr: z.string(),
  otherDeduction: z.string(),
  loanDeduction: z.string(),
  unpaidDays: z.string(),
  leaveDays: z.string(),
  otWorkdayHours: z.string(),
  otWorkdayDays: z.string(),
  otRestdayHours: z.string(),
  otRestdayDays: z.string(),
  overtimeEligible: z.boolean(),
  allowances: z.array(
    z.object({ name: z.string(), kind: allowanceKind, rate: z.string(), amount: z.string() })
  ),
  prorateDays: z.number().int().nullable(),
  monthDays: z.number().int().nullable(),
  leaveBalance: z.string(),
  finalPeriod: z.boolean(),
  earnings: z.string(),
  overtimePay: z.string(),
  dailyAllowance: z.string(),
  unpaidDeduction: z.string(),
  kesEmployer: z.string(),
  kesEmployee: z.string(),
  jhtEmployer: z.string(),
  jhtEmployee: z.string(),
  jpEmployer: z.string(),
  jpEmployee: z.string(),
  jkk: z.string(),
  jkm: z.string(),
  taxableGross: z.string(),
  terCategory: z.enum(['A', 'B', 'C']),
  terRate: z.number().nullable(),
  pph21: z.string(),
  netPay: z.string(),
  employerBpjs: z.string(),
})
export type PayrollLineInfo = z.infer<typeof payrollLineSchema>

const runTotals = z.object({
  earnings: z.string(),
  pph21: z.string(),
  employeeBpjs: z.string(),
  employerBpjs: z.string(),
  otherDeduction: z.string(),
  loanDeduction: z.string(),
  netPay: z.string(),
})

export const payrollRunSchema = z.object({
  id: z.string(),
  period: z.string(),
  status: z.enum(['draft', 'posted', 'void']),
  paidAt: z.number().int().nullable(),
  cashAccountCode: z.string().nullable(),
  totals: runTotals,
  lines: z.array(payrollLineSchema),
})
export type PayrollRunInfo = z.infer<typeof payrollRunSchema>

export const payrollConfigSchema = z.object({
  kesEmployer: whole,
  kesEmployee: whole,
  kesCap: whole,
  jhtEmployer: whole,
  jhtEmployee: whole,
  jpEmployer: whole,
  jpEmployee: whole,
  jpCap: whole,
  jkk: whole,
  jkm: whole,
  workDaysPerMonth: whole,
  overtimeDivisor: whole,
})
export type PayrollConfigInfo = z.infer<typeof payrollConfigSchema>

const employeeFields = {
  name: z.string().min(1).max(160),
  nik: z.string().max(20).nullable().optional(),
  npwp: z.string().max(25).nullable().optional(),
  ptkpStatus: ptkp,
  position: z.string().max(80).nullable().optional(),
  joinDate: epoch.nullable().optional(),
  endDate: epoch.nullable().optional(),
  baseSalary: whole,
  fixedAllowance: whole.optional(),
  bpjsKesehatan: z.boolean().optional(),
  bpjsKetenagakerjaan: z.boolean().optional(),
  bankName: z.string().max(80).nullable().optional(),
  bankAccount: z.string().max(40).nullable().optional(),
  overtimeEligible: z.boolean().optional(),
  annualLeave: whole.optional(),
  allowances: z.array(allowanceSchema).max(20).optional(),
}

export const payrollChannels = {
  'payroll:listEmployees': {
    channel: 'payroll:listEmployees',
    description: 'All employees',
    requestSchema: z.object({}),
    responseSchema: ok({ employees: z.array(employeeSchema) }),
  },
  'payroll:createEmployee': {
    channel: 'payroll:createEmployee',
    description: 'Add an employee',
    requestSchema: z.object(employeeFields),
    responseSchema: ok({ employee: employeeSchema }),
  },
  'payroll:updateEmployee': {
    channel: 'payroll:updateEmployee',
    description: 'Edit or (de)activate an employee',
    requestSchema: z
      .object(employeeFields)
      .partial()
      .extend({ id: z.string().min(1), isActive: z.boolean().optional() }),
    responseSchema: ok({ employee: employeeSchema }),
  },
  'payroll:listRuns': {
    channel: 'payroll:listRuns',
    description: 'Payroll runs (newest first) with totals',
    requestSchema: z.object({}),
    responseSchema: ok({
      runs: z.array(payrollRunSchema.omit({ lines: true }).extend({ employees: z.number().int() })),
    }),
  },
  'payroll:getRun': {
    channel: 'payroll:getRun',
    description: 'One payroll run with every line',
    requestSchema: z.object({ id: z.string().min(1) }),
    responseSchema: ok({ run: payrollRunSchema }),
  },
  'payroll:createRun': {
    channel: 'payroll:createRun',
    description: 'Draft the payroll for a month (all active employees)',
    requestSchema: z.object({ period }),
    responseSchema: ok({ run: payrollRunSchema }),
  },
  'payroll:updateLine': {
    channel: 'payroll:updateLine',
    description: 'Edit overtime, bonus / THR or deductions on a draft line',
    requestSchema: z.object({
      lineId: z.string().min(1),
      overtime: whole.optional(),
      bonus: whole.optional(),
      thr: whole.optional(),
      otherDeduction: whole.optional(),
      loanDeduction: whole.optional(),
      unpaidDays: whole.optional(),
      leaveDays: whole.optional(),
      otWorkdayHours: whole.optional(),
      otWorkdayDays: whole.optional(),
      otRestdayHours: whole.optional(),
      otRestdayDays: whole.optional(),
    }),
    responseSchema: ok({ run: payrollRunSchema }),
  },
  'payroll:deleteRun': {
    channel: 'payroll:deleteRun',
    description: 'Delete a draft payroll run',
    requestSchema: z.object({ id: z.string().min(1) }),
    responseSchema: okEmpty,
  },
  'payroll:postRun': {
    channel: 'payroll:postRun',
    description: 'Post and pay a payroll run from a cash / bank account',
    requestSchema: z.object({
      runId: z.string().min(1),
      cashAccountCode: z.string().regex(/^\d{3,6}$/),
    }),
    responseSchema: ok({ run: payrollRunSchema }),
  },
  'payroll:voidRun': {
    channel: 'payroll:voidRun',
    description: 'Void the latest posted payroll run of the year',
    requestSchema: z.object({ id: z.string().min(1) }),
    responseSchema: ok({ run: payrollRunSchema }),
  },
  'payroll:calculateThr': {
    channel: 'payroll:calculateThr',
    description: 'Set THR on every line of a draft run (by months of service)',
    requestSchema: z.object({ runId: z.string().min(1) }),
    responseSchema: ok({ run: payrollRunSchema }),
  },
  'payroll:listLoans': {
    channel: 'payroll:listLoans',
    description: 'Kasbon / loans with what is repaid and outstanding',
    requestSchema: z.object({ employeeId: z.string().optional() }),
    responseSchema: ok({ loans: z.array(employeeLoanSchema) }),
  },
  'payroll:createLoan': {
    channel: 'payroll:createLoan',
    description: 'Pay out a kasbon from a cash / bank account',
    requestSchema: z.object({
      employeeId: z.string().min(1),
      date: epoch,
      amount: whole,
      installment: whole,
      note: z.string().max(200).nullable().optional(),
      cashAccountCode: z.string().regex(/^\d{3,6}$/),
    }),
    responseSchema: ok({ loan: employeeLoanSchema }),
  },
  'payroll:voidLoan': {
    channel: 'payroll:voidLoan',
    description: 'Void a kasbon with nothing repaid yet',
    requestSchema: z.object({ id: z.string().min(1) }),
    responseSchema: okEmpty,
  },
  'payroll:getConfig': {
    channel: 'payroll:getConfig',
    description: 'BPJS rates and wage caps used by payroll',
    requestSchema: z.object({}),
    responseSchema: ok({ config: payrollConfigSchema }),
  },
  'payroll:setConfig': {
    channel: 'payroll:setConfig',
    description: 'Change BPJS rates / wage caps',
    requestSchema: payrollConfigSchema.partial(),
    responseSchema: ok({ config: payrollConfigSchema }),
  },
  'payroll:getScheme': {
    channel: 'payroll:getScheme',
    description: 'The effective payroll scheme and the engine it selects',
    requestSchema: z.strictObject({}),
    responseSchema: ok({ mode: z.enum(['ID', 'generic']), scheme: payrollSchemeSchema }),
  },
  'payroll:setScheme': {
    channel: 'payroll:setScheme',
    description: 'Store the generic payroll scheme',
    requestSchema: z.strictObject({ scheme: payrollSchemeSchema }),
    responseSchema: ok({ mode: z.enum(['ID', 'generic']), scheme: payrollSchemeSchema }),
  },
} as const
