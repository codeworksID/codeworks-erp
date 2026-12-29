/**
 * Parity — generic payroll (design D7) and the region switch that turns it
 * on (D2 `region:apply`).
 *
 * Runs against the Rust core.
 *
 * Covered here:
 *   - payroll:getScheme: the default scheme, mode 'ID' with no region and
 *     'generic' once the region is GB; admin only;
 *   - payroll:setScheme: shape errors (IPC_VALIDATION_FAILED), every
 *     SCHEME_INVALID rule with its exact message and the order they are
 *     checked in, the settings row, the audit row, canonical key order,
 *     unknown keys dropped, the 30-item / 20-bracket limits;
 *   - a full GB run: every line value, the `items` key, run totals, the
 *     six-account posting in GBP;
 *   - payroll:calculateThr outside Indonesia -> THR_NOT_AVAILABLE;
 *   - with no region (Indonesia) the existing engine is untouched, even
 *     with a scheme stored.
 *
 * Money in a generic line and in run totals is formatted with the base
 * currency's decimals (GBP: 2, IDR: 0); the Indonesian-only fields of a
 * generic line are the literal '0'.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  auditOf,
  GUEST_WINDOW,
  guard,
  LINE_KEYS,
  type LineShape,
  ledger,
  line,
  okField,
  payrollError,
  periodEnd,
  snapshot,
  type Totals,
} from './payroll-kit'

const LABEL = 'payroll-generic'
const PE_JAN = periodEnd(2027, 1)

const GB_REGION = {
  country: 'GB',
  baseCurrency: 'GBP',
  timezone: 'Europe/London',
  fiscalYearStartMonth: 4,
}

const DEFAULT_SCHEME = {
  items: [],
  incomeTax: { annualize: true, brackets: [] },
  workDaysPerMonth: '21',
  overtimeDivisor: '173',
  overtimeMultiplier: '1.5',
  restdayMultiplier: '2',
}

/** Every item key, in the order the scheme is stored and answered. */
const ITEM_KEYS = ['code', 'name', 'kind', 'calc', 'rate', 'amount', 'base', 'cap', 'preTax']

const PENSION = {
  code: 'PENSION',
  name: 'Pension',
  kind: 'deduction',
  calc: 'percent',
  rate: '5',
  amount: null,
  base: 'wage',
  cap: '4000',
  preTax: true,
}
const ER_PENSION = {
  code: 'ER_PENSION',
  name: 'Employer pension',
  kind: 'employer',
  calc: 'percent',
  rate: '3',
  amount: null,
  base: 'wage',
  cap: null,
  preTax: false,
}
const NI = {
  code: 'NI',
  name: 'National Insurance',
  kind: 'deduction',
  calc: 'percent',
  rate: '8',
  amount: null,
  base: 'gross',
  cap: '4189',
  preTax: false,
}
const TRAVEL = {
  code: 'TRAVEL',
  name: 'Travel allowance',
  kind: 'earning',
  calc: 'fixed',
  rate: null,
  amount: '150',
  base: 'wage',
  cap: null,
  preTax: false,
}

const GB_SCHEME = {
  items: [PENSION, ER_PENSION, NI, TRAVEL],
  incomeTax: {
    annualize: true,
    brackets: [
      { upTo: '12570', rate: '0' },
      { upTo: '50270', rate: '20' },
      { upTo: null, rate: '40' },
    ],
  },
  workDaysPerMonth: '21',
  overtimeDivisor: '173',
  overtimeMultiplier: '1.5',
  restdayMultiplier: '2',
}

/** Alice: salary 3000, no allowance, TK/0 (TER category A). */
const ALICE_INPUT = { name: 'Alice Smith', ptkpStatus: 'TK/0', baseSalary: '3000' }
/** Bob: salary 6000, no allowance, K/1 (TER category B). */
const BOB_INPUT = { name: 'Bob Jones', ptkpStatus: 'K/1', baseSalary: '6000' }
/** Ani from payroll.test.ts: K/3, 15.000.000, no Kesehatan, no overtime. */
const ANI_INPUT = {
  name: 'Ani Wijaya',
  ptkpStatus: 'K/3',
  baseSalary: '15000000',
  bpjsKesehatan: false,
  overtimeEligible: false,
  annualLeave: '14.5',
}

interface ItemAmount {
  code: string
  name: string
  kind: string
  amount: string
}

type GenericLine = LineShape & { items: ItemAmount[] }

interface RunShape {
  id: string
  period: string
  status: string
  paidAt: number | null
  cashAccountCode: string | null
  totals: Totals
  lines: GenericLine[]
}

function itemAmounts(pension: string, erPension: string, ni: string): ItemAmount[] {
  return [
    { code: 'PENSION', name: 'Pension', kind: 'deduction', amount: pension },
    { code: 'ER_PENSION', name: 'Employer pension', kind: 'employer', amount: erPension },
    { code: 'NI', name: 'National Insurance', kind: 'deduction', amount: ni },
    { code: 'TRAVEL', name: 'Travel allowance', kind: 'earning', amount: '150.00' },
  ]
}

/**
 * Alice, wage 3000:
 *   TRAVEL fixed 150.00; earnings = 3000 + 150 = 3150.00
 *   PENSION 5% x min(3000, 4000) = 150.00 (pre-tax)
 *   ER_PENSION 3% x 3000 = 90.00
 *   NI 8% x min(gross 3150, 4189) = 252.00
 *   taxable = 3150 - 150 = 3000.00; annual 36000
 *   tax = (0% x 12570 + 20% x (36000 - 12570)) / 12 = 4686 / 12 = 390.50
 *   net = 3150 - (150 + 252) - 390.50 - other = 2357.50 - other
 */
function aliceLine(
  ids: { id: string; employeeId: string },
  otherDeduction: '0' | '100' = '0'
): GenericLine {
  return {
    ...line({
      ...ids,
      employeeCode: 'EMP-0001',
      employeeName: 'Alice Smith',
      salary: '3000',
      earnings: '3150.00',
      overtimePay: '0.00',
      dailyAllowance: '0.00',
      unpaidDeduction: '0.00',
      taxableGross: '3000.00',
      terCategory: 'A',
      terRate: null,
      pph21: '390.50',
      netPay: otherDeduction === '0' ? '2357.50' : '2257.50',
      employerBpjs: '90.00',
      otherDeduction,
    }),
    items: itemAmounts('150.00', '90.00', '252.00'),
  }
}

/**
 * Bob, wage 6000:
 *   TRAVEL 150.00; earnings = 6150.00
 *   PENSION 5% x min(6000, 4000) = 200.00 (pre-tax)
 *   ER_PENSION 3% x 6000 = 180.00
 *   NI 8% x min(6150, 4189) = 335.12
 *   taxable = 6150 - 200 = 5950.00; annual 71400
 *   tax = (20% x (50270 - 12570) + 40% x (71400 - 50270)) / 12
 *       = (7540 + 8452) / 12 = 15992 / 12 = 1332.666.. -> 1332.67
 *   net = 6150 - (200 + 335.12) - 1332.67 = 4282.21
 */
function bobLine(ids: { id: string; employeeId: string }): GenericLine {
  return {
    ...line({
      ...ids,
      employeeCode: 'EMP-0002',
      employeeName: 'Bob Jones',
      ptkpStatus: 'K/1',
      salary: '6000',
      earnings: '6150.00',
      overtimePay: '0.00',
      dailyAllowance: '0.00',
      unpaidDeduction: '0.00',
      taxableGross: '5950.00',
      terCategory: 'B',
      terRate: null,
      pph21: '1332.67',
      netPay: '4282.21',
      employerBpjs: '180.00',
    }),
    items: itemAmounts('200.00', '180.00', '335.12'),
  }
}

describe.each(BACKENDS)('payroll generic ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await startWithHost(backend, LABEL)
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function applyGb(): Promise<void> {
    const res = await call('region:apply', GB_REGION)
    expect(res, JSON.stringify(res).slice(0, 400)).toMatchObject({
      ok: true,
      country: 'GB',
      baseCurrency: 'GBP',
    })
  }

  async function createEmployee(input: Record<string, unknown>): Promise<{ id: string }> {
    return okField<{ id: string }>(await call('payroll:createEmployee', input), 'employee')
  }

  async function createRun(period: string): Promise<RunShape> {
    return okField<RunShape>(await call('payroll:createRun', { period }), 'run')
  }

  async function schemeRow(): Promise<unknown[]> {
    return backend.sql("SELECT value FROM settings WHERE key = 'payroll.scheme'")
  }

  function invalid(message: string): Envelope {
    return { ok: false, code: 'SCHEME_INVALID', message }
  }

  // ── first and last day, in every time zone ───────────────────────────────

  it.each(['America/Los_Angeles', 'Pacific/Auckland', 'Asia/Tokyo'])(
    'counts the chosen first and last day in %s',
    async (timezone) => {
      const res = await call('region:apply', { ...GB_REGION, timezone })
      expect(res.ok, JSON.stringify(res)).toBe(true)
      // The staff form stores 05:00 UTC of the chosen day.
      const day = (month: number, date: number) => Date.UTC(2027, month - 1, date, 5) / 1000
      const hire = (name: string, dates: Record<string, number>) =>
        createEmployee({ name, ptkpStatus: 'TK/0', baseSalary: '3100', ...dates })
      await hire('Starts 1 March', { joinDate: day(3, 1) })
      await hire('Starts 2 March', { joinDate: day(3, 2) })
      await hire('Starts 1 April', { joinDate: day(4, 1) })
      await hire('Leaves 28 February', { endDate: day(2, 28) })
      await hire('Leaves 31 March', { endDate: day(3, 31) })
      await hire('Leaves 1 April', { endDate: day(4, 1) })
      const view = async (period: string) =>
        (await createRun(period)).lines.map((l) => [l.employeeName, l.prorateDays])
      expect(await view('2027-03')).toEqual([
        ['Starts 1 March', null],
        ['Starts 2 March', 30],
        ['Leaves 31 March', null],
        ['Leaves 1 April', null],
      ])
      expect(await view('2027-04')).toEqual([
        ['Starts 1 March', null],
        ['Starts 2 March', null],
        ['Starts 1 April', null],
        ['Leaves 1 April', 1],
      ])
    }
  )

  // ── getScheme / setScheme ───────────────────────────────────────────────

  describe('payroll:getScheme / setScheme', () => {
    it('answers the default scheme in mode ID with no region, and generic after GB', async () => {
      const res = await call('payroll:getScheme', {})
      expect(res).toEqual({ ok: true, mode: 'ID', scheme: DEFAULT_SCHEME })
      expect(Object.keys(res)).toEqual(['ok', 'mode', 'scheme'])
      expect(Object.keys(res.scheme as object)).toEqual(Object.keys(DEFAULT_SCHEME))
      await applyGb()
      expect(await call('payroll:getScheme', {})).toEqual({
        ok: true,
        mode: 'generic',
        scheme: DEFAULT_SCHEME,
      })
      // Reading writes nothing.
      expect(await schemeRow()).toEqual([])
    })

    it('stores the scheme, audits the settings row and answers like getScheme', async () => {
      await applyGb()
      const res = await call('payroll:setScheme', { scheme: GB_SCHEME })
      expect(res).toEqual({ ok: true, mode: 'generic', scheme: GB_SCHEME })
      expect(Object.keys(res)).toEqual(['ok', 'mode', 'scheme'])
      expect(await call('payroll:getScheme', {})).toEqual(res)
      expect(
        await backend.sql(
          "SELECT value, updated_at, updated_by_user_id FROM settings WHERE key = 'payroll.scheme'"
        )
      ).toEqual([{ value: JSON.stringify(GB_SCHEME), updated_at: T0, updated_by_user_id: rootId }])
      expect(
        (await auditOf(backend, 'settings')).filter((r) => r.entityId === 'payroll.scheme')
      ).toEqual([
        {
          actor: rootId,
          entity: 'settings',
          entityId: 'payroll.scheme',
          action: 'update',
          before: JSON.stringify({ value: null }),
          after: JSON.stringify({ value: JSON.stringify(GB_SCHEME) }),
          ts: T0,
        },
      ])
      // The same scheme again: nothing changes, no second audit row.
      expect(await call('payroll:setScheme', { scheme: GB_SCHEME })).toEqual(res)
      expect(
        (await auditOf(backend, 'settings')).filter((r) => r.entityId === 'payroll.scheme')
      ).toHaveLength(1)
    })

    it('stores keys in canonical order and drops unknown keys', async () => {
      await applyGb()
      const shuffled = {
        restdayMultiplier: '2',
        overtimeMultiplier: '1.5',
        overtimeDivisor: '173',
        workDaysPerMonth: '21',
        incomeTax: { brackets: [{ rate: '10', upTo: null, note: 'x' }], annualize: false },
        items: [
          {
            preTax: true,
            cap: null,
            base: 'wage',
            amount: null,
            rate: '5',
            calc: 'percent',
            kind: 'deduction',
            name: 'Pension',
            code: 'PENSION',
            extra: 1,
          },
        ],
        version: 2,
      }
      const canonical = {
        items: [{ ...PENSION, cap: null }],
        incomeTax: { annualize: false, brackets: [{ upTo: null, rate: '10' }] },
        workDaysPerMonth: '21',
        overtimeDivisor: '173',
        overtimeMultiplier: '1.5',
        restdayMultiplier: '2',
      }
      const res = await call('payroll:setScheme', { scheme: shuffled })
      expect(res).toEqual({ ok: true, mode: 'generic', scheme: canonical })
      const scheme = res.scheme as typeof canonical
      expect(Object.keys(scheme)).toEqual(Object.keys(DEFAULT_SCHEME))
      expect(Object.keys(scheme.items[0] ?? {})).toEqual(ITEM_KEYS)
      expect(Object.keys(scheme.incomeTax)).toEqual(['annualize', 'brackets'])
      expect(Object.keys(scheme.incomeTax.brackets[0] ?? {})).toEqual(['upTo', 'rate'])
      expect(await schemeRow()).toEqual([{ value: JSON.stringify(canonical) }])
    })

    it('accepts 30 items and 20 brackets, and stores a scheme while the region is Indonesia', async () => {
      const items = Array.from({ length: 30 }, (_, i) => ({
        ...TRAVEL,
        code: `I${String(i).padStart(2, '0')}`,
        name: 'N'.repeat(80),
      }))
      const brackets = Array.from({ length: 20 }, (_, i) => ({
        upTo: i === 19 ? null : String((i + 1) * 1000),
        rate: i === 19 ? '100' : '0.5',
      }))
      const scheme = { ...DEFAULT_SCHEME, items, incomeTax: { annualize: false, brackets } }
      expect(await call('payroll:setScheme', { scheme })).toEqual({
        ok: true,
        mode: 'ID',
        scheme,
      })
      expect(await schemeRow()).toEqual([{ value: JSON.stringify(scheme) }])
    })

    it('answers SCHEME_INVALID with the first problem and writes nothing', async () => {
      await applyGb()
      const before = await snapshot(backend)
      const audits = (await auditOf(backend, 'settings')).length
      const brackets = (b: Array<{ upTo: string | null; rate: string }>) => ({
        ...GB_SCHEME,
        incomeTax: { annualize: true, brackets: b },
      })
      const withItems = (items: unknown[]) => ({ ...GB_SCHEME, items })
      const CASES: Array<[unknown, string]> = [
        [
          withItems([PENSION, ER_PENSION, { ...NI, code: 'PENSION' }]),
          'duplicate item code: PENSION',
        ],
        [
          withItems([{ ...TRAVEL, code: 'BONUS', calc: 'percent', rate: '10', base: 'gross' }]),
          'earning items must use base wage: BONUS',
        ],
        // The base rule applies to fixed earnings too.
        [withItems([{ ...TRAVEL, base: 'gross' }]), 'earning items must use base wage: TRAVEL'],
        [withItems([{ ...NI, rate: null }]), 'rate is required for percent items: NI'],
        [withItems([{ ...TRAVEL, amount: null }]), 'amount is required for fixed items: TRAVEL'],
        [
          brackets([
            { upTo: '50270', rate: '20' },
            { upTo: '12570', rate: '0' },
            { upTo: null, rate: '40' },
          ]),
          'brackets must ascend',
        ],
        // Strictly ascending: an equal limit is refused.
        [
          brackets([
            { upTo: '12570', rate: '0' },
            { upTo: '12570', rate: '20' },
            { upTo: null, rate: '40' },
          ]),
          'brackets must ascend',
        ],
        [
          brackets([
            { upTo: null, rate: '0' },
            { upTo: '50270', rate: '20' },
            { upTo: null, rate: '40' },
          ]),
          'only the last bracket may be open',
        ],
        [
          brackets([
            { upTo: '12570', rate: '0' },
            { upTo: '50270', rate: '20' },
          ]),
          'the last bracket must be open',
        ],
        // Order: items in list order, each item duplicate -> base -> rate -> amount,
        // then brackets.
        [
          {
            ...withItems([
              { ...NI, rate: null },
              { ...TRAVEL, code: 'NI', amount: null },
            ]),
            incomeTax: { annualize: true, brackets: [{ upTo: '1', rate: '1' }] },
          },
          'rate is required for percent items: NI',
        ],
        [
          withItems([TRAVEL, { ...TRAVEL, base: 'gross', amount: null }]),
          'duplicate item code: TRAVEL',
        ],
        [
          withItems([{ ...TRAVEL, calc: 'percent', base: 'gross', rate: null }]),
          'earning items must use base wage: TRAVEL',
        ],
        [
          {
            ...withItems([PENSION, { ...ER_PENSION, calc: 'fixed', amount: null }]),
            incomeTax: { annualize: true, brackets: [{ upTo: '5', rate: '1' }] },
          },
          'amount is required for fixed items: ER_PENSION',
        ],
        [
          brackets([
            { upTo: '10', rate: '0' },
            { upTo: '5', rate: '0' },
            { upTo: '20', rate: '0' },
          ]),
          'brackets must ascend',
        ],
        [
          brackets([
            { upTo: '10', rate: '0' },
            { upTo: null, rate: '0' },
            { upTo: '5', rate: '0' },
          ]),
          'only the last bracket may be open',
        ],
      ]
      for (const [scheme, message] of CASES) {
        expect(await call('payroll:setScheme', { scheme }), message).toEqual(invalid(message))
      }
      expect(await snapshot(backend)).toEqual(before)
      expect(await schemeRow()).toEqual([])
      expect(await auditOf(backend, 'settings')).toHaveLength(audits)
    })

    it('answers IPC_VALIDATION_FAILED for malformed payloads and writes nothing', async () => {
      const item = (over: Record<string, unknown>) => ({
        scheme: { ...GB_SCHEME, items: [{ ...PENSION, ...over }] },
      })
      const top = (over: Record<string, unknown>) => ({ scheme: { ...GB_SCHEME, ...over } })
      const { rate: _rate, ...noRate } = PENSION
      const { workDaysPerMonth: _w, ...noWorkDays } = GB_SCHEME
      const TABLE: Array<[string, unknown]> = [
        ['payroll:getScheme', null],
        ['payroll:getScheme', 'x'],
        ['payroll:setScheme', null],
        ['payroll:setScheme', {}],
        ['payroll:setScheme', { scheme: null }],
        ['payroll:setScheme', { scheme: 'x' }],
        ['payroll:setScheme', { scheme: noWorkDays }],
        ['payroll:setScheme', top({ items: 'x' })],
        ['payroll:setScheme', top({ incomeTax: null })],
        ['payroll:setScheme', top({ incomeTax: { annualize: 'true', brackets: [] } })],
        ['payroll:setScheme', top({ incomeTax: { annualize: true } })],
        ['payroll:setScheme', top({ workDaysPerMonth: '' })],
        ['payroll:setScheme', top({ overtimeDivisor: 173 })],
        ['payroll:setScheme', top({ overtimeMultiplier: '1.' })],
        ['payroll:setScheme', top({ restdayMultiplier: '-2' })],
        ['payroll:setScheme', top({ restdayMultiplier: '2e0' })],
        [
          'payroll:setScheme',
          top({
            items: Array.from({ length: 31 }, (_, i) => ({ ...TRAVEL, code: `I${i}` })),
          }),
        ],
        [
          'payroll:setScheme',
          top({
            incomeTax: {
              annualize: true,
              brackets: Array.from({ length: 21 }, (_, i) => ({
                upTo: i === 20 ? null : String(i + 1),
                rate: '1',
              })),
            },
          }),
        ],
        [
          'payroll:setScheme',
          top({ incomeTax: { annualize: true, brackets: [{ upTo: null, rate: '100.5' }] } }),
        ],
        [
          'payroll:setScheme',
          top({ incomeTax: { annualize: true, brackets: [{ upTo: 'abc', rate: '1' }] } }),
        ],
        [
          'payroll:setScheme',
          top({ incomeTax: { annualize: true, brackets: [{ upTo: '-1', rate: '1' }] } }),
        ],
        ['payroll:setScheme', top({ incomeTax: { annualize: true, brackets: [{ upTo: null }] } })],
        ['payroll:setScheme', item({ code: 'pension' })],
        ['payroll:setScheme', item({ code: '' })],
        ['payroll:setScheme', item({ code: 'A'.repeat(21) })],
        ['payroll:setScheme', item({ code: 'NI-2' })],
        ['payroll:setScheme', item({ name: '' })],
        ['payroll:setScheme', item({ name: 'N'.repeat(81) })],
        ['payroll:setScheme', item({ kind: 'bonus' })],
        ['payroll:setScheme', item({ calc: 'ratio' })],
        ['payroll:setScheme', item({ rate: '101' })],
        ['payroll:setScheme', item({ rate: '-1' })],
        ['payroll:setScheme', item({ rate: 5 })],
        ['payroll:setScheme', item({ amount: '-1' })],
        ['payroll:setScheme', item({ amount: '1e3' })],
        ['payroll:setScheme', item({ base: 'net' })],
        ['payroll:setScheme', item({ base: null })],
        ['payroll:setScheme', item({ cap: '-1' })],
        ['payroll:setScheme', item({ cap: 4000 })],
        ['payroll:setScheme', item({ preTax: 'yes' })],
        ['payroll:setScheme', { scheme: { ...GB_SCHEME, items: [noRate] } }],
      ]
      await applyGb()
      const before = await snapshot(backend)
      const audits = (await auditOf(backend, 'settings')).length
      for (const [channel, payload] of TABLE) {
        const res = await call(channel, payload)
        expect(guard(res), `${channel} ${JSON.stringify(payload).slice(0, 200)}`).toEqual({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
        expect(res.message, channel).toMatch(
          new RegExp(`^IPC payload failed schema validation for channel "${channel}"`)
        )
      }
      expect(await snapshot(backend)).toEqual(before)
      expect(await schemeRow()).toEqual([])
      expect(await auditOf(backend, 'settings')).toHaveLength(audits)
    })
  })

  // ── a GB run ────────────────────────────────────────────────────────────

  describe('generic run (GB)', () => {
    it('computes every line, item and total, and posts the six-account entry in GBP', async () => {
      await applyGb()
      await call('payroll:setScheme', { scheme: GB_SCHEME })
      const alice = await createEmployee(ALICE_INPUT)
      const bob = await createEmployee(BOB_INPUT)
      const run = await createRun('2027-01')
      const ids = run.lines.map((l) => ({ id: l.id, employeeId: l.employeeId }))
      expect(ids.map((l) => l.employeeId)).toEqual([alice.id, bob.id])
      const aliceIds = ids[0] ?? { id: '', employeeId: '' }
      const bobIds = ids[1] ?? { id: '', employeeId: '' }

      // earnings 3150 + 6150; tax 390.50 + 1332.67; deductions 150 + 252 + 200 + 335.12;
      // employer 90 + 180; net 2357.50 + 4282.21.
      const drafted: RunShape = {
        id: run.id,
        period: '2027-01',
        status: 'draft',
        paidAt: null,
        cashAccountCode: null,
        totals: {
          earnings: '9300.00',
          pph21: '1723.17',
          employeeBpjs: '937.12',
          employerBpjs: '270.00',
          otherDeduction: '0.00',
          loanDeduction: '0.00',
          netPay: '6639.71',
        },
        lines: [aliceLine(aliceIds), bobLine(bobIds)],
      }
      expect(run).toEqual(drafted)
      expect(Object.keys(run.lines[0] ?? {})).toEqual([...LINE_KEYS, 'items'])
      expect(Object.keys(run.lines[0]?.items[0] ?? {})).toEqual(['code', 'name', 'kind', 'amount'])
      expect(Object.keys(run.totals)).toEqual(Object.keys(drafted.totals))
      expect(await call('payroll:getRun', { id: run.id })).toEqual({ ok: true, run: drafted })

      // Other deductions come off net pay only: Alice 2357.50 - 100 = 2257.50.
      const edited = okField<RunShape>(
        await call('payroll:updateLine', { lineId: aliceIds.id, otherDeduction: '100' }),
        'run'
      )
      const totals = {
        earnings: '9300.00',
        pph21: '1723.17',
        employeeBpjs: '937.12',
        employerBpjs: '270.00',
        otherDeduction: '100.00',
        loanDeduction: '0.00',
        netPay: '6539.71',
      }
      expect(edited).toEqual({
        ...drafted,
        totals,
        lines: [aliceLine(aliceIds, '100'), bobLine(bobIds)],
      })

      await backend.setNow(T0 + 120)
      const posted = okField<RunShape>(
        await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' }),
        'run'
      )
      expect(posted).toEqual({
        ...edited,
        status: 'posted',
        paidAt: PE_JAN,
        cashAccountCode: '1100',
      })
      expect(await call('payroll:getRun', { id: run.id })).toEqual({ ok: true, run: posted })

      const entry = (code: string, debit: string, credit: string) => ({
        ts: PE_JAN,
        memo: 'Payroll 2027-01',
        refType: 'payroll_run',
        refId: run.id,
        postedBy: rootId,
        code,
        debit,
        credit,
        currency: 'GBP',
      })
      // Dr 9300 + 270 = 9570 = Cr 6539.71 + 1723.17 + (937.12 + 270) + 100.
      expect(await ledger(backend)).toEqual([
        entry('5200', '9300.0000', '0.0000'),
        entry('5210', '270.0000', '0.0000'),
        entry('1100', '0.0000', '6539.7100'),
        entry('2310', '0.0000', '1723.1700'),
        entry('2320', '0.0000', '1207.1200'),
        entry('1250', '0.0000', '100.0000'),
      ])
    })

    it('calculateThr answers THR_NOT_AVAILABLE outside Indonesia and writes nothing', async () => {
      await applyGb()
      await createEmployee(ALICE_INPUT)
      const run = await createRun('2027-01')
      const before = await snapshot(backend)
      const refused = payrollError(
        'THR_NOT_AVAILABLE',
        'THR applies only to companies in Indonesia'
      )
      expect(await call('payroll:calculateThr', { runId: run.id })).toEqual(refused)
      // Checked before the run is looked up.
      expect(await call('payroll:calculateThr', { runId: 'nope' })).toEqual(refused)
      expect(await snapshot(backend)).toEqual(before)
    })
  })

  // ── Indonesia unchanged ─────────────────────────────────────────────────

  describe('no region (Indonesia)', () => {
    it('keeps the existing engine even with a scheme stored: Ani line as in payroll.test.ts', async () => {
      await call('payroll:setScheme', { scheme: GB_SCHEME })
      await createEmployee(ANI_INPUT)
      const run = await createRun('2027-01')
      const l = run.lines[0]
      expect(Object.keys(l ?? {})).toEqual(LINE_KEYS)
      expect(l).toMatchObject({
        earnings: '15000000',
        jhtEmployee: '300000',
        jpEmployee: '105474',
        taxableGross: '15081000',
        terCategory: 'C',
        terRate: 5,
        pph21: '754050',
        netPay: '13840476',
        employerBpjs: '846948',
      })
      expect(run.totals).toEqual({
        earnings: '15000000',
        pph21: '754050',
        employeeBpjs: '405474',
        employerBpjs: '846948',
        otherDeduction: '0',
        loanDeduction: '0',
        netPay: '13840476',
      })
    })
  })

  // ── access ──────────────────────────────────────────────────────────────

  describe('access', () => {
    const CHANNELS: Array<[string, unknown]> = [
      ['payroll:getScheme', {}],
      ['payroll:setScheme', { scheme: GB_SCHEME }],
    ]

    it('both channels need a signed-in window', async () => {
      const before = await snapshot(backend)
      for (const [channel, payload] of CHANNELS) {
        expect(guard(await call(channel, payload, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await snapshot(backend)).toEqual(before)
      expect(await schemeRow()).toEqual([])
    })

    it('both channels are admin only', async () => {
      const before = await snapshot(backend)
      for (const [channel, payload] of CHANNELS) {
        expect(await call(channel, payload, STAFF_WINDOW), channel).toMatchObject({
          ok: false,
          code: 'FORBIDDEN',
        })
      }
      expect(await snapshot(backend)).toEqual(before)
      expect(await schemeRow()).toEqual([])
    })
  })
})
