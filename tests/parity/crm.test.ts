/**
 * Parity — CRM: stages, leads, deals, won-deal conversion, activities and
 * the personal `crmActivities` bell entry (plan crm-attendance).
 *
 * Covered, on both backends:
 *   - crm:listStages / saveStages: the four seeded stages, rename, reorder,
 *     add, deactivate, every refusal (unknown, duplicate, missing, unnamed,
 *     none active, stage in use);
 *   - leads: create / update (partial, null clears) / list filters / soft
 *     delete; converted leads keep their status; open deals block delete;
 *   - deals: lines, lead conversion, update, move, lose, reopen, delete
 *     (activities go too), won deals final, every bad reference refused;
 *   - crm:winDeal: customer from the lead, from the lead's or the deal's
 *     customer, quote from the lines, header-only quote, no quote,
 *     customer_required, a deleted customer — refusals write nothing;
 *   - activities: create / list order and filters / complete / delete,
 *     visibility through assignment and through an owned deal, assignment
 *     rules, one target, reminder before due;
 *   - ownership (IDOR): a staff user gets CRM_NOT_FOUND on every read and
 *     write of another user's lead / deal / activity and never sees them in
 *     lists; owner / assignee reassignment is admin-only;
 *   - notifications:list `crmActivities` is per caller;
 *   - the sign-in and admin gates, payload validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  ADMIN_WINDOW,
  adminRequired,
  auditActions,
  CRM_HR_CHANNELS,
  CUST,
  CUST_GONE,
  call,
  count,
  DAY,
  err,
  expectInvalid,
  expectRefused,
  GUEST_WINDOW,
  guard,
  HOUR,
  ITEM,
  ITEM_OFF,
  ITEM2,
  KASIR_WINDOW,
  NANOID,
  ok,
  STAFF_WINDOW,
  seedHr,
  signInAll,
  type Users,
  unauthenticated,
} from './hr-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const ID = expect.stringMatching(NANOID)

const SEEDED = [
  { id: 'stage-new', systemKey: 'new', name: null, sortOrder: 0, isActive: true, openDeals: 0 },
  {
    id: 'stage-qualified',
    systemKey: 'qualified',
    name: null,
    sortOrder: 1,
    isActive: true,
    openDeals: 0,
  },
  {
    id: 'stage-proposal',
    systemKey: 'proposal',
    name: null,
    sortOrder: 2,
    isActive: true,
    openDeals: 0,
  },
  {
    id: 'stage-negotiation',
    systemKey: 'negotiation',
    name: null,
    sortOrder: 3,
    isActive: true,
    openDeals: 0,
  },
]

describe.each(BACKENDS)('crm ($name backend)', (backend) => {
  let users: Users

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    users = await signInAll(backend)
    await seedHr(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  async function lead(
    payload: Record<string, unknown>,
    sender: number = STAFF_WINDOW
  ): Promise<Envelope> {
    return (await ok(backend, 'crm:saveLead', payload, sender)).lead as Envelope
  }

  async function deal(
    payload: Record<string, unknown>,
    sender: number = STAFF_WINDOW
  ): Promise<Envelope> {
    return (await ok(backend, 'crm:saveDeal', payload, sender)).deal as Envelope
  }

  async function activity(
    payload: Record<string, unknown>,
    sender: number = STAFF_WINDOW
  ): Promise<Envelope> {
    return (await ok(backend, 'crm:saveActivity', payload, sender)).activity as Envelope
  }

  function leadShape(over: Record<string, unknown>): Envelope {
    return {
      id: ID,
      contactName: 'Budi',
      company: null,
      email: null,
      phone: null,
      source: null,
      status: 'new',
      customerId: null,
      customerName: null,
      ownerUserId: users.staffId,
      ownerName: 'Siti Staf',
      note: null,
      openDeals: 0,
      createdAt: T0,
      updatedAt: T0,
      ...over,
    }
  }

  function dealShape(over: Record<string, unknown>): Envelope {
    return {
      id: ID,
      title: 'Kertas',
      leadId: null,
      leadName: null,
      customerId: null,
      customerName: null,
      stageId: 'stage-new',
      stageKey: 'new',
      stageName: null,
      status: 'open',
      expectedValue: '0.0000',
      expectedCloseDate: null,
      probability: 0,
      lostReason: null,
      quoteId: null,
      quoteNumber: null,
      closedAt: null,
      ownerUserId: users.staffId,
      ownerName: 'Siti Staf',
      note: null,
      createdAt: T0,
      updatedAt: T0,
      ...over,
    }
  }

  async function names(
    channel: string,
    payload: unknown,
    key: string,
    field: string,
    sender = ADMIN_WINDOW
  ) {
    const res = await ok(backend, channel, payload, sender)
    return (res[key] as Envelope[]).map((r) => r[field])
  }

  // ── stages ───────────────────────────────────────────────────────────────

  describe('stages', () => {
    it('lists the seeded stages and saves renames, order, a new stage and an inactive one', async () => {
      expect(await call(backend, 'crm:listStages', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        stages: SEEDED,
      })
      const saved = await ok(backend, 'crm:saveStages', {
        stages: [
          { id: 'stage-qualified', name: '  Siap beli  ', isActive: true },
          { id: 'stage-new', name: null, isActive: true },
          { name: 'Demo', isActive: true },
          { id: 'stage-proposal', isActive: false },
          { id: 'stage-negotiation', name: '', isActive: true },
        ],
      })
      expect(saved.stages).toEqual([
        { ...SEEDED[1], name: 'Siap beli', sortOrder: 0 },
        { ...SEEDED[0], sortOrder: 1 },
        { id: ID, systemKey: null, name: 'Demo', sortOrder: 2, isActive: true, openDeals: 0 },
        { ...SEEDED[2], sortOrder: 3, isActive: false },
        { ...SEEDED[3], sortOrder: 4 },
      ])
      expect(await names('crm:listStages', {}, 'stages', 'id')).toEqual([
        'stage-qualified',
        'stage-new',
        (saved.stages as Envelope[])[2]?.id,
        'stage-negotiation',
      ])
      expect(await names('crm:listStages', { includeInactive: true }, 'stages', 'id')).toHaveLength(
        5
      )
      expect(await auditActions(backend, ['crm_stages'])).toEqual([['crm_stages', 'save']])
      // A new deal starts in the first active stage.
      expect((await deal({ title: 'Kertas' })).stageId).toBe('stage-qualified')
    })

    it('refuses bad stage lists and deactivating a stage with open deals; writes nothing', async () => {
      await deal({ title: 'Kertas', stageId: 'stage-proposal' })
      const all = SEEDED.map((s) => ({ id: s.id, isActive: true }))
      expect((await call(backend, 'crm:listStages', {})).stages).toEqual([
        SEEDED[0],
        SEEDED[1],
        { ...SEEDED[2], openDeals: 1 },
        SEEDED[3],
      ])
      const save = (stages: unknown[], expected: Envelope) =>
        expectRefused(backend, 'crm:saveStages', { stages }, expected)
      await save(
        [...all, { id: 'nope', isActive: true }],
        err('CRM_INVALID_INPUT', 'stage_not_found: nope')
      )
      await save(
        [...all, { id: 'stage-new', isActive: true }],
        err('CRM_INVALID_INPUT', 'stage_duplicate: stage-new')
      )
      await save(all.slice(0, 3), err('CRM_INVALID_INPUT', 'stage_missing: stage-negotiation'))
      await save(
        [...all, { name: '   ', isActive: true }],
        err('CRM_INVALID_INPUT', 'stage_name_required')
      )
      await save(
        all.map((s) => ({ ...s, isActive: false })),
        err('CRM_INVALID_INPUT', 'stage_none_active')
      )
      await save(
        all.map((s) => (s.id === 'stage-proposal' ? { ...s, isActive: false } : s)),
        err('CRM_CONFLICT', 'stage_in_use: stage-proposal')
      )
    })
  })

  // ── leads ────────────────────────────────────────────────────────────────

  describe('leads', () => {
    it('creates, updates, lists, filters and soft-deletes leads', async () => {
      const budi = await lead({
        contactName: '  Budi  ',
        company: 'PT Beta',
        email: 'budi@beta.co.id',
        phone: '0812',
        source: 'Pameran',
        note: 'hangat',
      })
      expect(budi).toEqual(
        leadShape({
          company: 'PT Beta',
          email: 'budi@beta.co.id',
          phone: '0812',
          source: 'Pameran',
          note: 'hangat',
        })
      )
      await backend.setNow(T0 + 60)
      const updated = await lead({
        id: budi.id,
        contactName: 'Budi S',
        status: 'contacted',
        customerId: CUST,
        phone: null,
      })
      expect(updated).toEqual(
        leadShape({
          id: budi.id,
          contactName: 'Budi S',
          company: 'PT Beta',
          email: 'budi@beta.co.id',
          source: 'Pameran',
          note: 'hangat',
          status: 'contacted',
          customerId: CUST,
          customerName: 'PT Alfa',
          updatedAt: T0 + 60,
        })
      )
      await backend.setNow(T0 + 120)
      const ani = await lead({ contactName: 'Ani', email: 'ani@x.com' })
      const list = (q: Record<string, unknown>) =>
        names('crm:listLeads', q, 'leads', 'contactName', STAFF_WINDOW)
      expect(await list({})).toEqual(['Ani', 'Budi S'])
      expect(await list({ search: 'beta' })).toEqual(['Budi S'])
      expect(await list({ search: 'ANI@' })).toEqual(['Ani'])
      expect(await list({ search: '%' })).toEqual([])
      expect(await list({ status: 'contacted' })).toEqual(['Budi S'])
      expect(await call(backend, 'crm:deleteLead', { id: ani.id }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await list({})).toEqual(['Budi S'])
      const rows = await backend.sql<{ deleted_at: number | null }>(
        'SELECT deleted_at FROM crm_leads WHERE id = ?',
        [ani.id]
      )
      expect(rows[0]?.deleted_at).toBe(T0 + 120)
      expect(await auditActions(backend, ['crm_lead'])).toEqual([
        ['crm_lead', 'create'],
        ['crm_lead', 'update'],
        ['crm_lead', 'create'],
        ['crm_lead', 'delete'],
      ])
    })

    it('leads: staff see and change only their own; admins see all and reassign', async () => {
      const mine = await lead({ contactName: 'Budi' })
      const theirs = await lead({ contactName: 'Cici' }, KASIR_WINDOW)
      expect(await names('crm:listLeads', {}, 'leads', 'id', KASIR_WINDOW)).toEqual([theirs.id])
      expect(
        await names('crm:listLeads', { ownerUserId: users.staffId }, 'leads', 'id', KASIR_WINDOW)
      ).toEqual([])
      const notFound = err('CRM_NOT_FOUND', `lead_not_found: ${mine.id}`)
      await expectRefused(
        backend,
        'crm:saveLead',
        { id: mine.id, contactName: 'x' },
        notFound,
        KASIR_WINDOW
      )
      await expectRefused(backend, 'crm:deleteLead', { id: mine.id }, notFound, KASIR_WINDOW)
      await expectRefused(
        backend,
        'crm:saveLead',
        { contactName: 'Dodi', ownerUserId: users.kasirId },
        err('FORBIDDEN', 'crm_owner_forbidden'),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveLead',
        { id: mine.id, contactName: 'Budi', ownerUserId: users.kasirId },
        err('FORBIDDEN', 'crm_owner_forbidden'),
        STAFF_WINDOW
      )
      expect((await lead({ contactName: 'Eko', ownerUserId: users.staffId })).ownerUserId).toBe(
        users.staffId
      )
      expect(await names('crm:listLeads', {}, 'leads', 'contactName')).toEqual([
        'Eko',
        'Cici',
        'Budi',
      ])
      await expectRefused(
        backend,
        'crm:saveLead',
        { id: mine.id, contactName: 'Budi', ownerUserId: 'ghost' },
        err('CRM_INVALID_INPUT', 'owner_not_found: ghost')
      )
      const gone = await backend.seedUser({
        username: 'lama',
        password: 'lama-pass-1',
        role: 'user',
      })
      await backend.exec('UPDATE users SET is_active = 0 WHERE id = ?', [gone.id])
      await expectRefused(
        backend,
        'crm:saveLead',
        { id: mine.id, contactName: 'Budi', ownerUserId: gone.id },
        err('CRM_INVALID_INPUT', `owner_not_found: ${gone.id}`)
      )
      const moved = await lead(
        { id: mine.id, contactName: 'Budi', ownerUserId: users.kasirId },
        ADMIN_WINDOW
      )
      expect(moved).toMatchObject({ ownerUserId: users.kasirId, ownerName: 'Kiki Kasir' })
      expect(await names('crm:listLeads', {}, 'leads', 'id', KASIR_WINDOW)).toEqual([
        theirs.id,
        mine.id,
      ])
      await expectRefused(
        backend,
        'crm:saveLead',
        { id: mine.id, contactName: 'x' },
        notFound,
        STAFF_WINDOW
      )
    })

    it('refuses a missing customer, a converted lead status change and deleting a lead with open deals', async () => {
      await expectRefused(
        backend,
        'crm:saveLead',
        { contactName: 'Budi', customerId: CUST_GONE },
        err('CRM_INVALID_INPUT', `customer_not_found: ${CUST_GONE}`),
        STAFF_WINDOW
      )
      const budi = await lead({ contactName: 'Budi' })
      const d = await deal({ title: 'Kertas', leadId: budi.id })
      const reread = (await ok(backend, 'crm:listLeads', {}, STAFF_WINDOW)).leads as Envelope[]
      expect(reread[0]).toMatchObject({ status: 'converted', openDeals: 1 })
      await expectRefused(
        backend,
        'crm:saveLead',
        { id: budi.id, contactName: 'Budi', status: 'qualified' },
        err('CRM_CONFLICT', `lead_converted: ${budi.id}`),
        STAFF_WINDOW
      )
      expect((await lead({ id: budi.id, contactName: 'Budi', note: 'ok' })).status).toBe(
        'converted'
      )
      await expectRefused(
        backend,
        'crm:deleteLead',
        { id: budi.id },
        err('CRM_CONFLICT', `lead_has_open_deals: ${budi.id}`),
        STAFF_WINDOW
      )
      await ok(backend, 'crm:loseDeal', { id: d.id, reason: 'Mahal' }, STAFF_WINDOW)
      expect(await call(backend, 'crm:deleteLead', { id: budi.id }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
    })
  })

  // ── deals ────────────────────────────────────────────────────────────────

  describe('deals', () => {
    it('creates a deal with lines, converts its lead, updates and reads it', async () => {
      const budi = await lead({ contactName: 'Budi' })
      const created = await deal({
        title: '  Kertas 100 rim  ',
        leadId: budi.id,
        expectedValue: '1500000',
        expectedCloseDate: '2027-02-28',
        probability: 40,
        note: 'rapat Senin',
        lines: [
          { itemId: ITEM, qty: '10', unitPrice: '12500.5', taxRate: '11' },
          { itemId: ITEM2, qty: '2', unitPrice: '1000' },
        ],
      })
      expect(created).toEqual({
        ...dealShape({
          title: 'Kertas 100 rim',
          leadId: budi.id,
          leadName: 'Budi',
          expectedValue: '1500000.0000',
          expectedCloseDate: '2027-02-28',
          probability: 40,
          note: 'rapat Senin',
        }),
        lines: [
          {
            id: ID,
            itemId: ITEM,
            sku: 'SKU-A',
            itemName: 'Kertas',
            qty: '10.0000',
            unitPrice: '12500.5000',
            taxRate: '11.0000',
            lineTotal: '125005.0000',
          },
          {
            id: ID,
            itemId: ITEM2,
            sku: 'SKU-B',
            itemName: 'Tinta',
            qty: '2.0000',
            unitPrice: '1000.0000',
            taxRate: '0.0000',
            lineTotal: '2000.0000',
          },
        ],
        activities: [],
      })
      const leadRow = await backend.sql<{ status: string }>(
        'SELECT status FROM crm_leads WHERE id = ?',
        [budi.id]
      )
      expect(leadRow[0]?.status).toBe('converted')
      await backend.setNow(T0 + 60)
      const updated = await deal({
        id: created.id,
        title: 'Kertas',
        stageId: 'stage-qualified',
        expectedCloseDate: null,
        lines: [{ itemId: ITEM2, qty: '1', unitPrice: '5' }],
      })
      expect(updated).toMatchObject({
        title: 'Kertas',
        stageId: 'stage-qualified',
        stageKey: 'qualified',
        expectedValue: '1500000.0000',
        expectedCloseDate: null,
        probability: 40,
        note: 'rapat Senin',
        updatedAt: T0 + 60,
      })
      expect(updated.lines).toEqual([
        {
          id: ID,
          itemId: ITEM2,
          sku: 'SKU-B',
          itemName: 'Tinta',
          qty: '1.0000',
          unitPrice: '5.0000',
          taxRate: '0.0000',
          lineTotal: '5.0000',
        },
      ])
      expect(await call(backend, 'crm:getDeal', { id: created.id }, STAFF_WINDOW)).toEqual({
        ok: true,
        deal: updated,
      })
      const { lines: _lines, activities: _acts, ...summary } = updated
      expect(
        (await ok(backend, 'crm:listDeals', { stageId: 'stage-qualified' }, STAFF_WINDOW)).deals
      ).toEqual([summary])
      expect((await ok(backend, 'crm:listDeals', { status: 'won' }, STAFF_WINDOW)).deals).toEqual(
        []
      )
      expect(
        (await ok(backend, 'crm:listDeals', { leadId: budi.id }, STAFF_WINDOW)).deals
      ).toHaveLength(1)
    })

    it('moves, loses, reopens and deletes deals; won deals are final', async () => {
      const d = await deal({ title: 'Kertas' })
      expect(
        (
          (await ok(backend, 'crm:moveDeal', { id: d.id, stageId: 'stage-proposal' }, STAFF_WINDOW))
            .deal as Envelope
        ).stageId
      ).toBe('stage-proposal')
      const lost = (
        await ok(backend, 'crm:loseDeal', { id: d.id, reason: '  Harga  ' }, STAFF_WINDOW)
      ).deal as Envelope
      expect(lost).toMatchObject({ status: 'lost', lostReason: 'Harga', closedAt: T0 })
      const notOpen = err('CRM_CONFLICT', `deal_not_open: ${d.id}`)
      await expectRefused(backend, 'crm:saveDeal', { id: d.id, title: 'x' }, notOpen, STAFF_WINDOW)
      await expectRefused(backend, 'crm:loseDeal', { id: d.id, reason: 'x' }, notOpen, STAFF_WINDOW)
      await expectRefused(
        backend,
        'crm:moveDeal',
        { id: d.id, stageId: 'nope' },
        err('CRM_INVALID_INPUT', 'stage_not_found: nope'),
        STAFF_WINDOW
      )
      const reopened = (
        await ok(backend, 'crm:moveDeal', { id: d.id, stageId: 'stage-negotiation' }, STAFF_WINDOW)
      ).deal as Envelope
      expect(reopened).toMatchObject({
        status: 'open',
        lostReason: null,
        closedAt: null,
        stageId: 'stage-negotiation',
      })
      await backend.exec(
        `INSERT INTO crm_activities (id, kind, subject, due_at_utc, deal_id, assigned_user_id, created_at, updated_at)
         VALUES ('act-x', 'call', 'Telepon', ?, ?, ?, ?, ?)`,
        [T0 + DAY, d.id, users.staffId, T0, T0]
      )
      expect(await call(backend, 'crm:deleteDeal', { id: d.id }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await count(backend, 'crm_activities')).toBe(0)
      expect(await call(backend, 'crm:getDeal', { id: d.id }, STAFF_WINDOW)).toEqual(
        err('CRM_NOT_FOUND', `deal_not_found: ${d.id}`)
      )
      const won = await deal({ title: 'Tinta', customerId: CUST })
      await ok(backend, 'crm:winDeal', { id: won.id, createQuote: false }, STAFF_WINDOW)
      await expectRefused(
        backend,
        'crm:deleteDeal',
        { id: won.id },
        err('CRM_CONFLICT', `deal_won: ${won.id}`),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:moveDeal',
        { id: won.id, stageId: 'stage-new' },
        err('CRM_CONFLICT', `deal_not_open: ${won.id}`),
        STAFF_WINDOW
      )
    })

    it('refuses bad references on save and writes nothing', async () => {
      const cici = await lead({ contactName: 'Cici' }, KASIR_WINDOW)
      const dodi = await lead({ contactName: 'Dodi', status: 'disqualified' })
      await expectRefused(
        backend,
        'crm:saveDeal',
        { title: 'x', leadId: cici.id },
        err('CRM_NOT_FOUND', `lead_not_found: ${cici.id}`),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveDeal',
        { title: 'x', leadId: dodi.id },
        err('CRM_CONFLICT', `lead_disqualified: ${dodi.id}`),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveDeal',
        { title: 'x', customerId: CUST_GONE },
        err('CRM_INVALID_INPUT', `customer_not_found: ${CUST_GONE}`),
        STAFF_WINDOW
      )
      await ok(backend, 'crm:saveStages', {
        stages: SEEDED.map((s) => ({ id: s.id, isActive: s.id !== 'stage-negotiation' })),
      })
      await expectRefused(
        backend,
        'crm:saveDeal',
        { title: 'x', stageId: 'stage-negotiation' },
        err('CRM_INVALID_INPUT', 'stage_not_found: stage-negotiation'),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveDeal',
        {
          title: 'x',
          lines: [
            { itemId: ITEM, qty: '1', unitPrice: '1' },
            { itemId: ITEM_OFF, qty: '1', unitPrice: '1' },
          ],
        },
        err('CRM_INVALID_INPUT', `item_not_found: ${ITEM_OFF}`),
        STAFF_WINDOW
      )
    })

    it('deals: staff see and change only their own; admins see all', async () => {
      const mine = await deal({ title: 'Kertas', customerId: CUST })
      expect((await ok(backend, 'crm:listDeals', {}, KASIR_WINDOW)).deals).toEqual([])
      const notFound = err('CRM_NOT_FOUND', `deal_not_found: ${mine.id}`)
      for (const [channel, payload] of [
        ['crm:getDeal', { id: mine.id }],
        ['crm:saveDeal', { id: mine.id, title: 'x' }],
        ['crm:moveDeal', { id: mine.id, stageId: 'stage-qualified' }],
        ['crm:winDeal', { id: mine.id }],
        ['crm:loseDeal', { id: mine.id, reason: 'x' }],
        ['crm:deleteDeal', { id: mine.id }],
        ['crm:listActivities', { dealId: mine.id }],
      ] as const) {
        await expectRefused(backend, channel, payload, notFound, KASIR_WINDOW)
      }
      await expectRefused(
        backend,
        'crm:saveActivity',
        { kind: 'call', subject: 'x', dueAtUtc: T0, dealId: mine.id },
        notFound,
        KASIR_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveDeal',
        { title: 'x', ownerUserId: users.kasirId },
        err('FORBIDDEN', 'crm_owner_forbidden'),
        STAFF_WINDOW
      )
      expect(await names('crm:listDeals', {}, 'deals', 'id')).toEqual([mine.id])
      const won = await ok(backend, 'crm:winDeal', { id: mine.id, createQuote: false })
      expect(won).toMatchObject({ customerId: CUST, quoteId: null })
    })
  })

  // ── win ──────────────────────────────────────────────────────────────────

  describe('win', () => {
    it('win: creates the customer from the lead and a draft quote from the lines', async () => {
      const budi = await lead({
        contactName: 'Budi',
        company: 'PT Beta',
        email: 'budi@beta.co.id',
        phone: '0812',
      })
      const d = await deal({
        title: 'Kertas',
        leadId: budi.id,
        lines: [
          { itemId: ITEM, qty: '10', unitPrice: '12500' },
          { itemId: ITEM2, qty: '2', unitPrice: '1000' },
        ],
      })
      await backend.setNow(T0 + 300)
      const res = await ok(backend, 'crm:winDeal', { id: d.id }, STAFF_WINDOW)
      expect(res.customerId).toEqual(ID)
      expect(res.quoteId).toEqual(ID)
      const quotes = await backend.sql<{
        id: string
        document_number: string | null
        customer_id: string
        status: string
        currency_code: string
        subtotal: string
        created_by_user_id: string | null
      }>(
        'SELECT id, document_number, customer_id, status, currency_code, subtotal, created_by_user_id FROM sales_quotes'
      )
      expect(quotes).toHaveLength(1)
      const q = quotes[0] as (typeof quotes)[number]
      expect(q).toMatchObject({
        id: res.quoteId,
        customer_id: res.customerId,
        status: 'draft',
        currency_code: 'IDR',
        created_by_user_id: users.staffId,
      })
      expect(Number(q.subtotal)).toBe(127000)
      const lines = await backend.sql<{
        item_id: string
        description: string
        qty: string
        unit_price: string
      }>(
        'SELECT item_id, description, qty, unit_price FROM sales_quote_lines WHERE sales_quote_id = ? ORDER BY sort_order',
        [res.quoteId]
      )
      expect(
        lines.map((l) => [l.item_id, l.description, Number(l.qty), Number(l.unit_price)])
      ).toEqual([
        [ITEM, 'Kertas', 10, 12500],
        [ITEM2, 'Tinta', 2, 1000],
      ])
      const customers = await backend.sql<{
        name: string
        email: string
        phone: string
        code: string | null
      }>('SELECT name, email, phone, code FROM customers WHERE id = ?', [res.customerId])
      expect(customers[0]).toMatchObject({
        name: 'PT Beta',
        email: 'budi@beta.co.id',
        phone: '0812',
      })
      expect(customers[0]?.code).toBeTruthy()
      const leadRow = await backend.sql<{ customer_id: string }>(
        'SELECT customer_id FROM crm_leads WHERE id = ?',
        [budi.id]
      )
      expect(leadRow[0]?.customer_id).toBe(res.customerId)
      expect(res.deal).toEqual(
        dealShape({
          id: d.id,
          leadId: budi.id,
          leadName: 'Budi',
          customerId: res.customerId,
          customerName: 'PT Beta',
          status: 'won',
          quoteId: res.quoteId,
          quoteNumber: q.document_number,
          closedAt: T0 + 300,
          updatedAt: T0 + 300,
        })
      )
      expect(await auditActions(backend, ['crm_deal'])).toEqual([
        ['crm_deal', 'create'],
        ['crm_deal', 'update'],
      ])
    })

    it("win: uses the deal's or the lead's customer, makes a header-only quote, or none", async () => {
      const customersBefore = await count(backend, 'customers')
      const a = await deal({ title: 'Jasa', customerId: CUST, expectedValue: '2500000' })
      const resA = await ok(backend, 'crm:winDeal', { id: a.id }, STAFF_WINDOW)
      expect(resA.customerId).toBe(CUST)
      const qa = await backend.sql<{ subtotal: string; total: string }>(
        'SELECT subtotal, total FROM sales_quotes WHERE id = ?',
        [resA.quoteId]
      )
      expect(qa.map((r) => [Number(r.subtotal), Number(r.total)])).toEqual([[2500000, 2500000]])
      expect(await count(backend, 'sales_quote_lines')).toBe(0)
      const cici = await lead({ contactName: 'Cici', customerId: CUST })
      const b = await deal({ title: 'Tinta', leadId: cici.id })
      const resB = await ok(backend, 'crm:winDeal', { id: b.id, createQuote: false }, STAFF_WINDOW)
      expect(resB).toMatchObject({ customerId: CUST, quoteId: null })
      expect((resB.deal as Envelope).customerId).toBe(CUST)
      expect(await count(backend, 'sales_quotes')).toBe(1)
      expect(await count(backend, 'customers')).toBe(customersBefore)
    })

    it('win: refuses a deal with no customer and no lead, a deleted customer and an inactive line item; nothing written', async () => {
      const c = await deal({
        title: 'Tanpa pelanggan',
        lines: [{ itemId: ITEM, qty: '1', unitPrice: '1' }],
      })
      await expectRefused(
        backend,
        'crm:winDeal',
        { id: c.id },
        err('CRM_INVALID_INPUT', `customer_required: ${c.id}`),
        STAFF_WINDOW
      )
      const d = await deal({ title: 'Kertas', customerId: CUST })
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, CUST])
      await expectRefused(
        backend,
        'crm:winDeal',
        { id: d.id },
        err('CRM_INVALID_INPUT', `customer_not_found: ${CUST}`),
        STAFF_WINDOW
      )
      const budi = await lead({ contactName: 'Budi', company: 'PT Beta' })
      const e = await deal({
        title: 'Barang nonaktif',
        leadId: budi.id,
        lines: [{ itemId: ITEM, qty: '1', unitPrice: '1' }],
      })
      await backend.exec('UPDATE items SET is_active = 0 WHERE id = ?', [ITEM])
      await expectRefused(
        backend,
        'crm:winDeal',
        { id: e.id },
        err('CRM_INVALID_INPUT', `item_not_found: ${ITEM}`),
        STAFF_WINDOW
      )
    })
  })

  // ── activities ───────────────────────────────────────────────────────────

  describe('activities', () => {
    it('creates, lists, completes, edits and deletes activities', async () => {
      const budi = await lead({ contactName: 'Budi' })
      const d = await deal({ title: 'Penawaran Kertas' })
      const callAct = await activity({
        kind: 'call',
        subject: '  Telepon Budi  ',
        dueAtUtc: T0 + DAY,
        remindAtUtc: T0 + DAY - HOUR,
        leadId: budi.id,
      })
      expect(callAct).toEqual({
        id: ID,
        kind: 'call',
        subject: 'Telepon Budi',
        note: null,
        dueAtUtc: T0 + DAY,
        remindAtUtc: T0 + DAY - HOUR,
        leadId: budi.id,
        dealId: null,
        relatedLabel: 'Budi',
        assignedUserId: users.staffId,
        assignedName: 'Siti Staf',
        doneAt: null,
        createdAt: T0,
        updatedAt: T0,
      })
      const task = await activity({
        kind: 'task',
        subject: 'Kirim penawaran',
        note: 'PDF',
        dueAtUtc: T0 + 2 * DAY,
        dealId: d.id,
      })
      expect(task).toMatchObject({
        dealId: d.id,
        relatedLabel: 'Penawaran Kertas',
        remindAtUtc: null,
      })
      const meeting = await activity({ kind: 'meeting', subject: 'Rapat', dueAtUtc: T0 + HOUR })
      expect(meeting.relatedLabel).toBeNull()
      const subjects = (q: Record<string, unknown>) =>
        names('crm:listActivities', q, 'activities', 'subject', STAFF_WINDOW)
      expect(await subjects({})).toEqual(['Rapat', 'Telepon Budi', 'Kirim penawaran'])
      expect(await subjects({ dealId: d.id })).toEqual(['Kirim penawaran'])
      expect(await subjects({ leadId: budi.id })).toEqual(['Telepon Budi'])
      await backend.setNow(T0 + 60)
      const done = await ok(
        backend,
        'crm:completeActivity',
        { id: callAct.id, done: true },
        STAFF_WINDOW
      )
      expect((done.activity as Envelope).doneAt).toBe(T0 + 60)
      expect(await subjects({ open: true })).toEqual(['Rapat', 'Kirim penawaran'])
      const undone = await ok(
        backend,
        'crm:completeActivity',
        { id: callAct.id, done: false },
        STAFF_WINDOW
      )
      expect((undone.activity as Envelope).doneAt).toBeNull()
      const edited = await activity({
        id: callAct.id,
        kind: 'call',
        subject: 'Telepon ulang',
        dueAtUtc: T0 + DAY,
        leadId: null,
      })
      expect(edited).toMatchObject({
        subject: 'Telepon ulang',
        leadId: null,
        relatedLabel: null,
        remindAtUtc: T0 + DAY - HOUR,
        updatedAt: T0 + 60,
      })
      expect(await call(backend, 'crm:deleteActivity', { id: meeting.id }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await subjects({})).toEqual(['Telepon ulang', 'Kirim penawaran'])
      const detail = (await ok(backend, 'crm:getDeal', { id: d.id }, STAFF_WINDOW)).deal as Envelope
      expect((detail.activities as Envelope[]).map((a) => a.subject)).toEqual(['Kirim penawaran'])
      expect(await auditActions(backend, ['crm_activity'])).toEqual([
        ['crm_activity', 'create'],
        ['crm_activity', 'create'],
        ['crm_activity', 'create'],
        ['crm_activity', 'update'],
        ['crm_activity', 'update'],
        ['crm_activity', 'update'],
        ['crm_activity', 'delete'],
      ])
    })

    it('activities: staff see their own, assigned and those on deals they own', async () => {
      const adminDeal = await deal({ title: 'Deal admin' }, ADMIN_WINDOW)
      const forStaff = await activity(
        {
          kind: 'task',
          subject: 'Untuk staf',
          dueAtUtc: T0 + DAY,
          dealId: adminDeal.id,
          assignedUserId: users.staffId,
        },
        ADMIN_WINDOW
      )
      expect(forStaff).toMatchObject({ assignedUserId: users.staffId, assignedName: 'Siti Staf' })
      expect(await names('crm:listActivities', {}, 'activities', 'subject', STAFF_WINDOW)).toEqual([
        'Untuk staf',
      ])
      await ok(backend, 'crm:completeActivity', { id: forStaff.id, done: true }, STAFF_WINDOW)
      const staffDeal = await deal({ title: 'Deal staf' })
      const onDeal = await activity({
        kind: 'call',
        subject: 'Di deal staf',
        dueAtUtc: T0 + 2 * DAY,
        dealId: staffDeal.id,
      })
      const privateAct = await activity({
        kind: 'meeting',
        subject: 'Pribadi',
        dueAtUtc: T0 + 3 * DAY,
      })
      await activity(
        {
          id: onDeal.id,
          kind: 'call',
          subject: 'Di deal staf',
          dueAtUtc: T0 + 2 * DAY,
          assignedUserId: users.kasirId,
        },
        ADMIN_WINDOW
      )
      expect(await names('crm:listActivities', {}, 'activities', 'subject', KASIR_WINDOW)).toEqual([
        'Di deal staf',
      ])
      expect(await names('crm:listActivities', {}, 'activities', 'subject', STAFF_WINDOW)).toEqual([
        'Untuk staf',
        'Di deal staf',
        'Pribadi',
      ])
      expect(
        await names(
          'crm:listActivities',
          { assignedUserId: users.staffId },
          'activities',
          'subject',
          KASIR_WINDOW
        )
      ).toEqual([])
      const notFound = err('CRM_NOT_FOUND', `activity_not_found: ${privateAct.id}`)
      await expectRefused(
        backend,
        'crm:completeActivity',
        { id: privateAct.id, done: true },
        notFound,
        KASIR_WINDOW
      )
      await expectRefused(
        backend,
        'crm:deleteActivity',
        { id: privateAct.id },
        notFound,
        KASIR_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveActivity',
        { id: privateAct.id, kind: 'meeting', subject: 'x', dueAtUtc: T0 },
        notFound,
        KASIR_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveActivity',
        { kind: 'call', subject: 'x', dueAtUtc: T0, assignedUserId: users.kasirId },
        err('FORBIDDEN', 'crm_assignee_forbidden'),
        STAFF_WINDOW
      )
      const cici = await lead({ contactName: 'Cici' }, KASIR_WINDOW)
      await expectRefused(
        backend,
        'crm:saveActivity',
        { kind: 'call', subject: 'x', dueAtUtc: T0, leadId: cici.id },
        err('CRM_NOT_FOUND', `lead_not_found: ${cici.id}`),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveActivity',
        { kind: 'call', subject: 'x', dueAtUtc: T0, assignedUserId: 'ghost' },
        err('CRM_INVALID_INPUT', 'assignee_not_found: ghost')
      )
      expect(await names('crm:listActivities', {}, 'activities', 'subject')).toHaveLength(3)
      await expectRefused(
        backend,
        'crm:listActivities',
        { leadId: cici.id },
        err('CRM_NOT_FOUND', `lead_not_found: ${cici.id}`),
        STAFF_WINDOW
      )
      // Visible through an owned lead: the admin's lead moves to staff.
      const adminLead = await lead({ contactName: 'Dewi' }, ADMIN_WINDOW)
      await activity(
        {
          kind: 'call',
          subject: 'Lewat lead',
          dueAtUtc: T0 + 4 * DAY,
          leadId: adminLead.id,
          assignedUserId: users.kasirId,
        },
        ADMIN_WINDOW
      )
      expect(
        await names('crm:listActivities', {}, 'activities', 'subject', STAFF_WINDOW)
      ).not.toContain('Lewat lead')
      await lead(
        { id: adminLead.id, contactName: 'Dewi', ownerUserId: users.staffId },
        ADMIN_WINDOW
      )
      expect(await names('crm:listActivities', {}, 'activities', 'subject', STAFF_WINDOW)).toEqual([
        'Untuk staf',
        'Di deal staf',
        'Pribadi',
        'Lewat lead',
      ])
    })

    it('activities on a soft-deleted lead disappear from lists, writes and the bell', async () => {
      const budi = await lead({ contactName: 'Budi' })
      const late = await activity({
        kind: 'call',
        subject: 'Telepon Budi',
        dueAtUtc: T0 - DAY,
        leadId: budi.id,
      })
      const bell = async () =>
        (
          (await ok(backend, 'notifications:list', {}, STAFF_WINDOW)).notifications as Envelope[]
        ).find((n) => n.kind === 'crmActivities')
      expect(await bell()).toMatchObject({ count: 1 })
      await ok(backend, 'crm:deleteLead', { id: budi.id }, STAFF_WINDOW)
      expect(await names('crm:listActivities', {}, 'activities', 'id', STAFF_WINDOW)).toEqual([])
      expect(await names('crm:listActivities', {}, 'activities', 'id')).toEqual([])
      await expectRefused(
        backend,
        'crm:completeActivity',
        { id: late.id, done: true },
        err('CRM_NOT_FOUND', `activity_not_found: ${late.id}`),
        STAFF_WINDOW
      )
      expect(await bell()).toBeUndefined()
    })

    it('refuses two targets and a reminder after the due time', async () => {
      const budi = await lead({ contactName: 'Budi' })
      const d = await deal({ title: 'Kertas' })
      await expectRefused(
        backend,
        'crm:saveActivity',
        { kind: 'call', subject: 'x', dueAtUtc: T0, leadId: budi.id, dealId: d.id },
        err('CRM_INVALID_INPUT', 'activity_one_target'),
        STAFF_WINDOW
      )
      await expectRefused(
        backend,
        'crm:saveActivity',
        { kind: 'call', subject: 'x', dueAtUtc: T0, remindAtUtc: T0 + 1 },
        err('CRM_INVALID_INPUT', 'remind_after_due'),
        STAFF_WINDOW
      )
    })
  })

  // ── notifications ────────────────────────────────────────────────────────

  describe('notifications', () => {
    async function bell(sender: number): Promise<Envelope[]> {
      return (await ok(backend, 'notifications:list', {}, sender)).notifications as Envelope[]
    }

    function crmEntry(list: Envelope[]): Envelope | undefined {
      return list.find((n) => n.kind === 'crmActivities')
    }

    it("notifications: crmActivities lists only the caller's due activities", async () => {
      const d = await deal({ title: 'Kertas' })
      const late = await activity({
        kind: 'call',
        subject: 'Lewat',
        dueAtUtc: T0 - 2 * DAY,
        dealId: d.id,
      })
      const remind = await activity({
        kind: 'task',
        subject: 'Ingat',
        dueAtUtc: T0 + DAY,
        remindAtUtc: T0 - 60,
      })
      await activity({ kind: 'task', subject: 'Nanti', dueAtUtc: T0 + DAY })
      const finished = await activity({ kind: 'task', subject: 'Selesai', dueAtUtc: T0 - DAY })
      await ok(backend, 'crm:completeActivity', { id: finished.id, done: true }, STAFF_WINDOW)
      const adminAct = await activity(
        { kind: 'meeting', subject: 'Punya admin', dueAtUtc: T0 - DAY },
        ADMIN_WINDOW
      )

      const staffBell = await bell(STAFF_WINDOW)
      expect(crmEntry(staffBell)).toEqual({
        kind: 'crmActivities',
        severity: 'critical',
        count: 2,
        total: null,
        entries: [
          {
            id: late.id,
            refType: 'crm_activity',
            label: 'Lewat',
            sublabel: 'Kertas',
            amount: null,
            dateUtc: T0 - 2 * DAY,
            days: 2,
          },
          {
            id: remind.id,
            refType: 'crm_activity',
            label: 'Ingat',
            sublabel: null,
            amount: null,
            dateUtc: T0 + DAY,
            days: -1,
          },
        ],
      })
      const kinds = staffBell.map((n) => n.kind as string)
      const at = kinds.indexOf('crmActivities')
      for (const before of [
        'overdueInvoices',
        'billsDueSoon',
        'lowStock',
        'expiredLots',
        'expiringLots',
        'workOrdersOverdue',
      ]) {
        if (kinds.includes(before)) expect(kinds.indexOf(before), before).toBeLessThan(at)
      }
      for (const after of ['staleDrafts', 'recurringDue']) {
        if (kinds.includes(after)) expect(kinds.indexOf(after), after).toBeGreaterThan(at)
      }
      expect(crmEntry(await bell(ADMIN_WINDOW))).toMatchObject({
        severity: 'critical',
        count: 1,
        entries: [{ id: adminAct.id, label: 'Punya admin', days: 1 }],
      })
      expect(crmEntry(await bell(KASIR_WINDOW))).toBeUndefined()
      await ok(backend, 'crm:completeActivity', { id: late.id, done: true }, STAFF_WINDOW)
      expect(crmEntry(await bell(STAFF_WINDOW))).toMatchObject({ severity: 'warning', count: 1 })
      await ok(backend, 'crm:deleteDeal', { id: d.id }, STAFF_WINDOW)
      await ok(backend, 'crm:completeActivity', { id: remind.id, done: true }, STAFF_WINDOW)
      expect(crmEntry(await bell(STAFF_WINDOW))).toBeUndefined()
    })
  })

  // ── gates and validation ────────────────────────────────────────────────

  it('sign-in and admin gates', async () => {
    const crm = CRM_HR_CHANNELS.filter(([c]) => c.startsWith('crm:'))
    expect(crm).toHaveLength(16)
    for (const [channel] of crm) {
      expect(await call(backend, channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
    }
    for (const [channel, policy] of crm) {
      const res = await call(backend, channel, {}, STAFF_WINDOW)
      if (policy === 'admin') expect(res, channel).toEqual(adminRequired(channel))
      else expect(['UNAUTHENTICATED', 'FORBIDDEN'], channel).not.toContain(res.code)
    }
  })

  it('validates the payloads', async () => {
    await expectInvalid(backend, 'crm:saveStages', [
      { stages: [] },
      { stages: Array.from({ length: 21 }, () => ({ name: 'x', isActive: true })) },
      { stages: [{ name: 'x'.repeat(61), isActive: true }] },
      { stages: [{ id: 'stage-new' }] },
    ])
    await expectInvalid(
      backend,
      'crm:saveLead',
      [
        {},
        { contactName: '   ' },
        { contactName: 'x'.repeat(201) },
        { contactName: 'x', email: 'not-an-email' },
        { contactName: 'x', phone: '1'.repeat(51) },
        { contactName: 'x', status: 'converted' },
        { contactName: 'x', note: 'x'.repeat(2001) },
        { contactName: 'x', ownerUserId: '' },
      ],
      STAFF_WINDOW
    )
    await expectInvalid(
      backend,
      'crm:listLeads',
      [{ status: 'nope' }, { search: 'x'.repeat(101) }],
      STAFF_WINDOW
    )
    await expectInvalid(
      backend,
      'crm:saveDeal',
      [
        { title: '' },
        { title: 'x', expectedValue: '-1' },
        { title: 'x', probability: 101 },
        { title: 'x', probability: 1.5 },
        { title: 'x', expectedCloseDate: '2027-13-01' },
        { title: 'x', lines: [{ itemId: ITEM, qty: '0', unitPrice: '1' }] },
        { title: 'x', lines: [{ itemId: ITEM, qty: '1', unitPrice: '-1' }] },
        {
          title: 'x',
          lines: Array.from({ length: 101 }, () => ({ itemId: ITEM, qty: '1', unitPrice: '1' })),
        },
      ],
      STAFF_WINDOW
    )
    await expectInvalid(backend, 'crm:moveDeal', [{ id: 'x' }, { stageId: 'x' }], STAFF_WINDOW)
    await expectInvalid(
      backend,
      'crm:loseDeal',
      [
        { id: 'x', reason: '  ' },
        { id: 'x', reason: 'x'.repeat(301) },
      ],
      STAFF_WINDOW
    )
    await expectInvalid(backend, 'crm:winDeal', [{}, { id: 'x', createQuote: 'yes' }], STAFF_WINDOW)
    await expectInvalid(
      backend,
      'crm:saveActivity',
      [
        { kind: 'email', subject: 'x', dueAtUtc: T0 },
        { kind: 'call', subject: '', dueAtUtc: T0 },
        { kind: 'call', subject: 'x', dueAtUtc: -1 },
        { kind: 'call', subject: 'x', dueAtUtc: 1.5 },
        { kind: 'call', subject: 'x' },
      ],
      STAFF_WINDOW
    )
    await expectInvalid(
      backend,
      'crm:completeActivity',
      [{ id: 'x' }, { id: 'x', done: 1 }],
      STAFF_WINDOW
    )
    await expectInvalid(backend, 'crm:deleteActivity', [{}, { id: '' }], STAFF_WINDOW)
    expect(
      guard(await call(backend, 'crm:listStages', { includeInactive: 'yes' }, STAFF_WINDOW))
    ).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  })
})
