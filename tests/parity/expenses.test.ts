/**
 * Parity — expense categories, claims, approval journals, payment, voids,
 * cash advances, receipts on claims and the admins' `expenseClaimsPending`
 * bell entry (plan leave-expenses).
 *
 * Covered:
 *   - expenses:saveCategory / listCategories (account checks, name clash);
 *   - claims: draft with lines and tax taken out of the amount, update,
 *     list / get, submit, cancel, delete and their state rules;
 *   - ownership: staff see and change only their employee's claims and
 *     advances; receipts on a claim (attachments:list / open / delete / add)
 *     follow the claim's visibility; a closed claim refuses new receipts;
 *   - approval journal (expense accounts, input tax, payable), payment
 *     journal, void of a paid claim (both reversed), rejection;
 *   - advances: issue, settle through claims (fully and partly), void of a
 *     settling claim, return of leftover cash, void of an untouched advance;
 *   - notifications:list `expenseClaimsPending` for admins only;
 *   - gates and validation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  ADMIN_WINDOW,
  adminRequired,
  auditActions,
  call,
  DAY,
  EMP_A,
  EMP_B,
  err,
  GUEST_WINDOW,
  KASIR_WINDOW,
  linkUsers,
  NANOID,
  ok,
  STAFF_WINDOW,
  seedHr,
  signInAll,
  type Users,
  unauthenticated,
} from './hr-kit'
import {
  entries,
  insertTaxCode,
  invalid,
  LEAVE_EXPENSE_CHANNELS,
  net,
  refused,
  TAX,
} from './people-kit'

const ID = expect.stringMatching(NANOID)

describe.each(BACKENDS)('expenses ($name backend)', (backend) => {
  let users: Users
  let transport = ''
  let office = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    users = await signInAll(backend)
    await seedHr(backend)
    await linkUsers(backend, users)
    await insertTaxCode(backend, T0 - DAY)
    transport = (
      (await ok(backend, 'expenses:saveCategory', { name: 'Transport', accountCode: '5600' }))
        .category as Envelope
    ).id as string
    office = (
      (await ok(backend, 'expenses:saveCategory', { name: 'Kantor', accountCode: '5700' }))
        .category as Envelope
    ).id as string
  })

  afterEach(async () => {
    await backend.stop()
  })

  /** Transport 50 000 (no tax) + office 111 000 incl. 11 % VAT. */
  function twoLines() {
    return [
      { expenseDate: '2027-01-10', categoryId: transport, description: 'Taksi', amount: '50000' },
      {
        expenseDate: '2027-01-11',
        categoryId: office,
        description: 'Kertas',
        amount: '111000',
        taxCodeId: TAX,
      },
    ]
  }

  async function claim(
    payload: Record<string, unknown>,
    sender: number = STAFF_WINDOW
  ): Promise<Envelope> {
    return (await ok(backend, 'expenses:saveClaim', payload, sender)).claim as Envelope
  }

  async function submitted(payload: Record<string, unknown>, sender = STAFF_WINDOW) {
    const c = await claim(payload, sender)
    await ok(backend, 'expenses:submitClaim', { id: c.id }, sender)
    return c
  }

  async function approve(id: unknown, approvedAtUtc?: number): Promise<Envelope> {
    const res = await ok(backend, 'expenses:decideClaim', {
      id,
      decision: 'approve',
      ...(approvedAtUtc === undefined ? {} : { approvedAtUtc }),
    })
    return res.claim as Envelope
  }

  async function advance(amount: string): Promise<Envelope> {
    const res = await ok(backend, 'expenses:issueAdvance', {
      employeeId: EMP_A,
      amount,
      cashAccountCode: '1100',
      issuedAtUtc: T0,
    })
    return res.advance as Envelope
  }

  async function advanceById(id: unknown, sender = ADMIN_WINDOW): Promise<Envelope | undefined> {
    const list = (await ok(backend, 'expenses:listAdvances', {}, sender)).advances as Envelope[]
    return list.find((a) => a.id === id)
  }

  // ── categories ───────────────────────────────────────────────────────────

  it('categories: create, rename, deactivate; account and name refusals', async () => {
    expect(await call(backend, 'expenses:listCategories', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      categories: [
        {
          id: office,
          name: 'Kantor',
          accountCode: '5700',
          accountName: 'Beban Perlengkapan Kantor',
          isActive: true,
        },
        {
          id: transport,
          name: 'Transport',
          accountCode: '5600',
          accountName: 'Beban Transportasi',
          isActive: true,
        },
      ],
    })
    const renamed = await ok(backend, 'expenses:saveCategory', {
      id: transport,
      name: '  Perjalanan  ',
      accountCode: '5900',
      isActive: false,
    })
    expect(renamed.category).toEqual({
      id: transport,
      name: 'Perjalanan',
      accountCode: '5900',
      accountName: 'Beban Lain-lain',
      isActive: false,
    })
    expect(
      ((await ok(backend, 'expenses:listCategories', {})).categories as Envelope[]).map((c) => c.id)
    ).toEqual([office])
    expect(
      (
        (await ok(backend, 'expenses:listCategories', { includeInactive: true }))
          .categories as Envelope[]
      ).map((c) => c.id)
    ).toEqual([office, transport])
    await refused(
      backend,
      'expenses:saveCategory',
      { name: 'kantor ', accountCode: '5600' },
      err('EXPENSE_CONFLICT', 'category_name_taken')
    )
    await refused(
      backend,
      'expenses:saveCategory',
      { name: 'Bank', accountCode: '1100' },
      err('ACCOUNT_INVALID', 'account_invalid: 1100')
    )
    await refused(
      backend,
      'expenses:saveCategory',
      { name: 'Hilang', accountCode: '9999' },
      err('ACCOUNT_INVALID', 'account_invalid: 9999')
    )
    await refused(
      backend,
      'expenses:saveCategory',
      { id: 'ghost', name: 'x', accountCode: '5600' },
      err('EXPENSE_NOT_FOUND', 'category_not_found: ghost')
    )
    expect(await auditActions(backend, ['expense_category'])).toEqual([
      ['expense_category', 'create'],
      ['expense_category', 'create'],
      ['expense_category', 'update'],
    ])
  })

  // ── claims ───────────────────────────────────────────────────────────────

  it('claims: draft with lines and tax, update, submit, cancel and delete', async () => {
    const draft = await claim({ title: '  Dinas Bandung  ', note: 'Januari', lines: twoLines() })
    expect(draft).toEqual({
      id: ID,
      employeeId: EMP_A,
      employeeCode: 'EMP-0001',
      employeeName: 'Siti Rahma',
      status: 'draft',
      title: 'Dinas Bandung',
      note: 'Januari',
      total: '161000.0000',
      taxTotal: '11000.0000',
      advanceId: null,
      settledFromAdvance: '0.0000',
      payable: '0.0000',
      submittedAt: null,
      decidedByName: null,
      decidedAt: null,
      decisionNote: null,
      approvedAtUtc: null,
      paidAtUtc: null,
      paidCashAccountCode: null,
      createdAt: T0,
      updatedAt: T0,
      lines: [
        {
          id: ID,
          expenseDate: '2027-01-10',
          categoryId: transport,
          categoryName: 'Transport',
          accountCode: '5600',
          description: 'Taksi',
          amount: '50000.0000',
          taxCodeId: null,
          taxRate: '0.0000',
          taxAmount: '0.0000',
        },
        {
          id: ID,
          expenseDate: '2027-01-11',
          categoryId: office,
          categoryName: 'Kantor',
          accountCode: '5700',
          description: 'Kertas',
          amount: '111000.0000',
          taxCodeId: TAX,
          taxRate: '11.0000',
          taxAmount: '11000.0000',
        },
      ],
    })
    await backend.setNow(T0 + 60)
    const updated = await claim({
      id: draft.id,
      title: 'Dinas Bandung',
      lines: [{ expenseDate: '2027-01-12', categoryId: office, amount: '100.5', taxCodeId: TAX }],
    })
    expect(updated).toMatchObject({
      total: '100.5000',
      taxTotal: '9.9600',
      note: 'Januari',
      updatedAt: T0 + 60,
    })
    expect(await call(backend, 'expenses:getClaim', { id: draft.id }, STAFF_WINDOW)).toEqual({
      ok: true,
      claim: updated,
    })
    const sent = await ok(backend, 'expenses:submitClaim', { id: draft.id }, STAFF_WINDOW)
    expect(sent.claim).toMatchObject({ status: 'submitted', submittedAt: T0 + 60 })
    const notDraft = err('EXPENSE_CONFLICT', `claim_not_draft: ${draft.id}`)
    await refused(
      backend,
      'expenses:saveClaim',
      { id: draft.id, title: 'x', lines: twoLines() },
      notDraft,
      STAFF_WINDOW
    )
    await refused(backend, 'expenses:submitClaim', { id: draft.id }, notDraft, STAFF_WINDOW)
    await refused(backend, 'expenses:deleteClaim', { id: draft.id }, notDraft, STAFF_WINDOW)
    const cancelled = await ok(backend, 'expenses:cancelClaim', { id: draft.id }, STAFF_WINDOW)
    expect((cancelled.claim as Envelope).status).toBe('cancelled')
    await refused(
      backend,
      'expenses:cancelClaim',
      { id: draft.id },
      err('EXPENSE_CONFLICT', `claim_not_cancellable: ${draft.id}`),
      STAFF_WINDOW
    )
    const other = await claim({ title: 'Hapus saya', lines: twoLines() })
    expect(await call(backend, 'expenses:deleteClaim', { id: other.id }, STAFF_WINDOW)).toEqual({
      ok: true,
    })
    await refused(
      backend,
      'expenses:getClaim',
      { id: other.id },
      err('EXPENSE_NOT_FOUND', `claim_not_found: ${other.id}`),
      STAFF_WINDOW
    )
    await refused(
      backend,
      'expenses:saveClaim',
      { title: 'x', lines: [{ expenseDate: '2027-01-10', categoryId: 'nope', amount: '1' }] },
      err('EXPENSE_INVALID_INPUT', 'category_not_found: nope'),
      STAFF_WINDOW
    )
    await refused(
      backend,
      'expenses:saveClaim',
      {
        title: 'x',
        lines: [{ expenseDate: '2027-01-10', categoryId: office, amount: '1', taxCodeId: 'nope' }],
      },
      err('EXPENSE_INVALID_INPUT', 'tax_code_not_found: nope'),
      STAFF_WINDOW
    )
    expect(
      (
        (await ok(backend, 'expenses:listClaims', { status: 'cancelled' }, STAFF_WINDOW))
          .claims as Envelope[]
      ).map((c) => c.id)
    ).toEqual([draft.id])
    expect(await auditActions(backend, ['expense_claim'])).toEqual([
      ['expense_claim', 'create'],
      ['expense_claim', 'update'],
      ['expense_claim', 'update'],
      ['expense_claim', 'update'],
      ['expense_claim', 'create'],
      ['expense_claim', 'delete'],
    ])
  })

  it('claims: staff see and change only their own, receipts included', async () => {
    const mine = await claim({ title: 'Dinas', lines: twoLines() })
    const theirs = await claim({ title: 'Kasir', lines: twoLines() }, KASIR_WINDOW)
    const ids = async (payload: Record<string, unknown>, sender: number) =>
      ((await ok(backend, 'expenses:listClaims', payload, sender)).claims as Envelope[]).map(
        (c) => c.id
      )
    expect(await ids({}, KASIR_WINDOW)).toEqual([theirs.id])
    expect(await ids({}, ADMIN_WINDOW)).toEqual([theirs.id, mine.id])
    expect(await ids({ employeeId: EMP_B }, ADMIN_WINDOW)).toEqual([theirs.id])
    await refused(
      backend,
      'expenses:listClaims',
      { employeeId: EMP_A },
      err('FORBIDDEN', 'hr_employee_forbidden'),
      KASIR_WINDOW
    )
    const notFound = err('EXPENSE_NOT_FOUND', `claim_not_found: ${mine.id}`)
    for (const [channel, payload] of [
      ['expenses:getClaim', { id: mine.id }],
      ['expenses:saveClaim', { id: mine.id, title: 'x', lines: twoLines() }],
      ['expenses:deleteClaim', { id: mine.id }],
      ['expenses:submitClaim', { id: mine.id }],
      ['expenses:cancelClaim', { id: mine.id }],
    ] as const) {
      await refused(backend, channel, payload, notFound, KASIR_WINDOW)
    }
    await refused(
      backend,
      'expenses:saveClaim',
      { employeeId: EMP_A, title: 'x', lines: twoLines() },
      err('FORBIDDEN', 'hr_employee_forbidden'),
      KASIR_WINDOW
    )
    await refused(
      backend,
      'expenses:saveClaim',
      { id: mine.id, employeeId: EMP_B, title: 'x', lines: twoLines() },
      err('EXPENSE_INVALID_INPUT', 'employee_fixed')
    )
    const adv = await advance('100000')
    await refused(
      backend,
      'expenses:saveClaim',
      { title: 'x', advanceId: adv.id, lines: twoLines() },
      err('EXPENSE_INVALID_INPUT', `advance_not_open: ${adv.id}`),
      KASIR_WINDOW
    )
    expect(await advanceById(adv.id, KASIR_WINDOW)).toBeUndefined()
    await refused(
      backend,
      'expenses:listAdvances',
      { employeeId: EMP_A },
      err('FORBIDDEN', 'hr_employee_forbidden'),
      KASIR_WINDOW
    )
    expect(await advanceById(adv.id, STAFF_WINDOW)).toMatchObject({ employeeId: EMP_A })

    // Receipts follow the claim.
    await backend.exec(
      `INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at)
       VALUES ('att-1', 'expense_claim', ?, 'struk.jpg', '00000000-0000-4000-8000-000000000001.jpg', 'image/jpeg', 10, ?, ?)`,
      [mine.id, users.staffId, T0]
    )
    const listed = await ok(
      backend,
      'attachments:list',
      { entity: 'expense_claim', entityId: mine.id },
      STAFF_WINDOW
    )
    expect((listed.attachments as Envelope[]).map((a) => [a.id, a.fileName])).toEqual([
      ['att-1', 'struk.jpg'],
    ])
    const target = err('ATTACHMENT_NOT_FOUND', `attachment_target_not_found: ${mine.id}`)
    await refused(
      backend,
      'attachments:list',
      { entity: 'expense_claim', entityId: mine.id },
      target,
      KASIR_WINDOW
    )
    await refused(
      backend,
      'attachments:add',
      { entity: 'expense_claim', entityId: mine.id },
      target,
      KASIR_WINDOW
    )
    const att = err('ATTACHMENT_NOT_FOUND', 'attachment_not_found: att-1')
    await refused(backend, 'attachments:open', { id: 'att-1' }, att, KASIR_WINDOW)
    await refused(backend, 'attachments:delete', { id: 'att-1' }, att, KASIR_WINDOW)
    expect(
      (
        (await ok(backend, 'attachments:list', { entity: 'expense_claim', entityId: mine.id }))
          .attachments as Envelope[]
      ).length
    ).toBe(1)
    await ok(backend, 'expenses:submitClaim', { id: mine.id }, STAFF_WINDOW)
    await approve(mine.id)
    await refused(
      backend,
      'attachments:add',
      { entity: 'expense_claim', entityId: mine.id },
      err('ATTACHMENT_FORBIDDEN', 'claim_locked'),
      STAFF_WINDOW
    )
  })

  // ── approval, payment, void ──────────────────────────────────────────────

  it('approve, pay and void a claim with tax', async () => {
    const c = await submitted({ title: 'Dinas', lines: twoLines() })
    await backend.setNow(T0 + 120)
    const approved = await approve(c.id, T0 - DAY)
    expect(approved).toMatchObject({
      status: 'approved',
      settledFromAdvance: '0.0000',
      payable: '161000.0000',
      approvedAtUtc: T0 - DAY,
      decidedByName: 'Rina Admin',
      decidedAt: T0 + 120,
      paidAtUtc: null,
    })
    expect(await net(backend, c.id as string, ['expense_claim'])).toEqual({
      '1400': '11000.0000',
      '2330': '-161000.0000',
      '5600': '50000.0000',
      '5700': '100000.0000',
    })
    expect(await entries(backend, c.id as string)).toEqual([['expense_claim', T0 - DAY]])
    await refused(
      backend,
      'expenses:decideClaim',
      { id: c.id, decision: 'reject' },
      err('EXPENSE_CONFLICT', `claim_not_submitted: ${c.id}`)
    )
    await refused(
      backend,
      'expenses:payClaim',
      { id: c.id, cashAccountCode: '1250', paidAtUtc: T0 },
      err('EXPENSE_INVALID_INPUT', 'invalid_cash_account: 1250')
    )
    const paid = await ok(backend, 'expenses:payClaim', {
      id: c.id,
      cashAccountCode: '1110',
      paidAtUtc: T0 + 60,
    })
    expect(paid.claim).toMatchObject({
      status: 'paid',
      paidAtUtc: T0 + 60,
      paidCashAccountCode: '1110',
    })
    expect(await net(backend, c.id as string, ['expense_claim_payment'])).toEqual({
      '1110': '-161000.0000',
      '2330': '161000.0000',
    })
    await refused(
      backend,
      'expenses:payClaim',
      { id: c.id, cashAccountCode: '1110', paidAtUtc: T0 + 60 },
      err('EXPENSE_CONFLICT', `claim_not_approved: ${c.id}`)
    )
    const voided = await ok(backend, 'expenses:voidClaim', { id: c.id })
    // Seeded in Indonesia, so the books read in Indonesian.
    const memos = await backend.sql<{ memo: string }>('SELECT memo FROM journal_entries')
    expect(new Set(memos.map((e) => e.memo.replace(/ EMP-\d+$/, '')))).toContain(
      'Batal klaim biaya'
    )
    expect((voided.claim as Envelope).status).toBe('void')
    expect(
      await net(backend, c.id as string, [
        'expense_claim',
        'expense_claim_void',
        'expense_claim_payment',
        'expense_claim_payment_void',
      ])
    ).toEqual({
      '1110': '0.0000',
      '1400': '0.0000',
      '2330': '0.0000',
      '5600': '0.0000',
      '5700': '0.0000',
    })
    expect(await entries(backend, c.id as string)).toEqual([
      ['expense_claim', T0 - DAY],
      ['expense_claim_payment', T0 + 60],
      ['expense_claim_payment_void', T0 + 60],
      ['expense_claim_void', T0 - DAY],
    ])
    await refused(
      backend,
      'expenses:voidClaim',
      { id: c.id },
      err('EXPENSE_CONFLICT', `claim_not_posted: ${c.id}`)
    )
    expect(await auditActions(backend, ['expense_claim'])).toEqual([
      ['expense_claim', 'create'],
      ['expense_claim', 'update'],
      ['expense_claim', 'post'],
      ['expense_claim', 'post'],
      ['expense_claim', 'void'],
    ])
  })

  it('rejects a claim without posting anything', async () => {
    const c = await submitted({ title: 'Dinas', lines: twoLines() })
    const res = await ok(backend, 'expenses:decideClaim', {
      id: c.id,
      decision: 'reject',
      note: ' kurang struk ',
    })
    expect(res.claim).toMatchObject({
      status: 'rejected',
      decisionNote: 'kurang struk',
      decidedByName: 'Rina Admin',
      approvedAtUtc: null,
      payable: '0.0000',
    })
    expect(await entries(backend, c.id as string)).toEqual([])
    await refused(
      backend,
      'expenses:voidClaim',
      { id: c.id },
      err('EXPENSE_CONFLICT', `claim_not_posted: ${c.id}`)
    )
    await refused(
      backend,
      'expenses:decideClaim',
      { id: 'ghost', decision: 'approve' },
      err('EXPENSE_NOT_FOUND', 'claim_not_found: ghost')
    )
  })

  // ── advances ─────────────────────────────────────────────────────────────

  it('advances: issue, settle through claims, return and void', async () => {
    const adv = await advance('100000')
    expect(adv).toEqual({
      id: ID,
      employeeId: EMP_A,
      employeeCode: 'EMP-0001',
      employeeName: 'Siti Rahma',
      issuedAtUtc: T0,
      amount: '100000.0000',
      settled: '0.0000',
      returned: '0.0000',
      open: '100000.0000',
      cashAccountCode: '1100',
      note: null,
      status: 'open',
      createdAt: T0,
    })
    expect(await net(backend, adv.id as string, ['employee_advance'])).toEqual({
      '1100': '-100000.0000',
      '1260': '100000.0000',
    })
    const line = (amount: string) => [{ expenseDate: '2027-01-10', categoryId: transport, amount }]

    // Fully covered by the advance: paid at approval.
    const c1 = await submitted({ title: 'Bensin', advanceId: adv.id, lines: line('60000') })
    const a1 = await approve(c1.id)
    expect(a1).toMatchObject({
      status: 'paid',
      settledFromAdvance: '60000.0000',
      payable: '0.0000',
      paidAtUtc: T0,
    })
    expect(await net(backend, c1.id as string, ['expense_claim'])).toEqual({
      '1260': '-60000.0000',
      '5600': '60000.0000',
    })
    expect(await advanceById(adv.id)).toMatchObject({
      settled: '60000.0000',
      open: '40000.0000',
      status: 'open',
    })

    // Partly covered: the rest is payable; the advance closes.
    const c2 = await submitted({ title: 'Tol', advanceId: adv.id, lines: line('70000') })
    const a2 = await approve(c2.id)
    expect(a2).toMatchObject({
      status: 'approved',
      settledFromAdvance: '40000.0000',
      payable: '30000.0000',
    })
    expect(await net(backend, c2.id as string, ['expense_claim'])).toEqual({
      '1260': '-40000.0000',
      '2330': '-30000.0000',
      '5600': '70000.0000',
    })
    expect(await advanceById(adv.id)).toMatchObject({ open: '0.0000', status: 'closed' })
    await refused(
      backend,
      'expenses:returnAdvance',
      { advanceId: adv.id, amount: '1', cashAccountCode: '1100', returnedAtUtc: T0 },
      err('EXPENSE_CONFLICT', `advance_not_open: ${adv.id}`)
    )

    // Voiding the second claim gives the advance its balance back.
    await ok(backend, 'expenses:voidClaim', { id: c2.id })
    expect(await advanceById(adv.id)).toMatchObject({
      settled: '60000.0000',
      open: '40000.0000',
      status: 'open',
    })
    await refused(
      backend,
      'expenses:returnAdvance',
      { advanceId: adv.id, amount: '50000', cashAccountCode: '1100', returnedAtUtc: T0 },
      err('EXPENSE_INVALID_INPUT', 'advance_return_exceeds: 40000.0000')
    )
    const returned = await ok(backend, 'expenses:returnAdvance', {
      advanceId: adv.id,
      amount: '40000',
      cashAccountCode: '1100',
      returnedAtUtc: T0 + 60,
    })
    expect(returned.advance).toMatchObject({
      returned: '40000.0000',
      open: '0.0000',
      status: 'closed',
    })
    const settlement = await backend.sql<{ id: string }>(
      "SELECT id FROM employee_advance_settlements WHERE kind = 'return'"
    )
    expect(await net(backend, settlement[0]?.id as string, ['employee_advance_return'])).toEqual({
      '1100': '40000.0000',
      '1260': '-40000.0000',
    })
    await refused(
      backend,
      'expenses:voidAdvance',
      { id: adv.id },
      err('EXPENSE_CONFLICT', `advance_has_settlements: ${adv.id}`)
    )

    // An untouched advance can be voided.
    const spare = await advance('25000')
    const voided = await ok(backend, 'expenses:voidAdvance', { id: spare.id })
    expect((voided.advance as Envelope).status).toBe('void')
    expect(
      await net(backend, spare.id as string, ['employee_advance', 'employee_advance_void'])
    ).toEqual({
      '1100': '0.0000',
      '1260': '0.0000',
    })
    await refused(
      backend,
      'expenses:saveClaim',
      { title: 'x', advanceId: spare.id, lines: line('1') },
      err('EXPENSE_INVALID_INPUT', `advance_not_open: ${spare.id}`),
      STAFF_WINDOW
    )
    await refused(
      backend,
      'expenses:issueAdvance',
      { employeeId: 'ghost', amount: '1', cashAccountCode: '1100', issuedAtUtc: T0 },
      err('HR_NOT_FOUND', 'employee_not_found: ghost')
    )
    await refused(
      backend,
      'expenses:issueAdvance',
      { employeeId: EMP_A, amount: '1', cashAccountCode: '5600', issuedAtUtc: T0 },
      err('EXPENSE_INVALID_INPUT', 'invalid_cash_account: 5600')
    )
    expect(
      ((await ok(backend, 'expenses:listAdvances', { status: 'void' })).advances as Envelope[]).map(
        (a) => a.id
      )
    ).toEqual([spare.id])
    expect(await auditActions(backend, ['employee_advance'])).toEqual([
      ['employee_advance', 'create'],
      ['employee_advance', 'update'],
      ['employee_advance', 'create'],
      ['employee_advance', 'void'],
    ])
  })

  // ── notifications ────────────────────────────────────────────────────────

  it('notifications: expenseClaimsPending for admins only', async () => {
    const c = await submitted({ title: 'Dinas Bandung', lines: twoLines() })
    const pending = async (sender: number) =>
      ((await ok(backend, 'notifications:list', {}, sender)).notifications as Envelope[]).find(
        (n) => n.kind === 'expenseClaimsPending'
      )
    expect(await pending(ADMIN_WINDOW)).toEqual({
      kind: 'expenseClaimsPending',
      severity: 'info',
      count: 1,
      total: '161000.0000',
      entries: [
        {
          id: c.id,
          refType: 'expense_claim',
          label: 'Dinas Bandung',
          sublabel: 'Siti Rahma',
          amount: '161000.0000',
          dateUtc: T0,
          days: null,
        },
      ],
    })
    expect(await pending(STAFF_WINDOW)).toBeUndefined()
    await approve(c.id)
    expect(await pending(ADMIN_WINDOW)).toBeUndefined()
  })

  // ── gates and validation ────────────────────────────────────────────────

  it('sign-in and admin gates', async () => {
    const exp = LEAVE_EXPENSE_CHANNELS.filter(([c]) => c.startsWith('expenses:'))
    expect(exp).toHaveLength(15)
    for (const [channel] of exp) {
      expect(await call(backend, channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
    }
    for (const [channel, policy] of exp) {
      const res = await call(backend, channel, {}, STAFF_WINDOW)
      if (policy === 'admin') expect(res, channel).toEqual(adminRequired(channel))
      else expect(['UNAUTHENTICATED', 'FORBIDDEN'], channel).not.toContain(res.code)
    }
  })

  it('validates the payloads', async () => {
    await invalid(backend, 'expenses:saveCategory', [
      { name: '', accountCode: '5600' },
      { name: 'x'.repeat(81), accountCode: '5600' },
      { name: 'x', accountCode: '56' },
      { name: 'x', accountCode: '5600a' },
    ])
    const good = { expenseDate: '2027-01-10', categoryId: 'c', amount: '1' }
    await invalid(
      backend,
      'expenses:saveClaim',
      [
        { title: 'x', lines: [] },
        { title: '  ', lines: [good] },
        { title: 'x'.repeat(201), lines: [good] },
        { title: 'x', lines: Array.from({ length: 51 }, () => good) },
        { title: 'x', lines: [{ ...good, amount: '0' }] },
        { title: 'x', lines: [{ ...good, amount: '-5' }] },
        { title: 'x', lines: [{ ...good, expenseDate: '2027-1-10' }] },
        { title: 'x', lines: [{ ...good, description: 'x'.repeat(201) }] },
        { title: 'x', note: 'x'.repeat(1001), lines: [good] },
      ],
      STAFF_WINDOW
    )
    await invalid(backend, 'expenses:listClaims', [{ status: 'open' }], STAFF_WINDOW)
    await invalid(backend, 'expenses:decideClaim', [
      { id: 'x', decision: 'maybe' },
      { id: 'x', decision: 'approve', approvedAtUtc: -1 },
    ])
    await invalid(backend, 'expenses:payClaim', [
      { id: 'x', cashAccountCode: '1100' },
      { id: 'x', cashAccountCode: 'kas', paidAtUtc: T0 },
    ])
    await invalid(backend, 'expenses:issueAdvance', [
      { employeeId: EMP_A, amount: '0', cashAccountCode: '1100', issuedAtUtc: T0 },
      { employeeId: EMP_A, amount: '1', cashAccountCode: '1100' },
      {
        employeeId: EMP_A,
        amount: '1',
        cashAccountCode: '1100',
        issuedAtUtc: T0,
        note: 'x'.repeat(201),
      },
    ])
    await invalid(backend, 'expenses:returnAdvance', [
      { advanceId: 'x', amount: '-1', cashAccountCode: '1100', returnedAtUtc: T0 },
      { amount: '1', cashAccountCode: '1100', returnedAtUtc: T0 },
    ])
    await invalid(backend, 'expenses:listAdvances', [{ status: 'closedx' }], STAFF_WINDOW)
    await invalid(
      backend,
      'attachments:list',
      [{ entity: 'expense_claimx', entityId: 'x' }],
      STAFF_WINDOW
    )
  })
})
