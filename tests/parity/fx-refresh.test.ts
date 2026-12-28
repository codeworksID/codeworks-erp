/**
 * Parity — `fx:refresh` against the Frankfurter rate provider (design D10,
 * plan global-ready).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port. The
 * network is never reached: fx-kit.ts answers the provider URL through the
 * shell seam (TS `setFxHttpGet`, Rust bridge `setHost.httpResponses`).
 *
 * The region is unset, so the base currency is IDR and the URL is
 * https://api.frankfurter.dev/v1/latest?base=IDR. The seeded currencies
 * are IDR and USD (both active); tests add EUR / JPY / GBP rows by SQL.
 *
 * Covered:
 *   - no seam: today's fx_provider_not_configured failure is kept;
 *   - success: only active currencies other than the base, in code order,
 *     rate = JS Number -> string, as_of_utc = UTC midnight of `date`,
 *     source 'frankfurter', the answer, the audit row, the URL; staff may
 *     refresh;
 *   - INSERT OR IGNORE: the same date again writes 0; a newly activated
 *     currency is added next to the existing row;
 *   - number formatting edge cases;
 *   - every failure mode with its exact message and nothing written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invokeOutcome, STAFF_WINDOW, signInBoth } from './fixtures'
import { fakeRates, httpGets, resetFakeRates } from './fx-kit'
import { BACKENDS, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const URL_IDR = 'https://api.frankfurter.dev/v1/latest?base=IDR'
const DATE = '2027-01-14'
// T0 = 1_800_000_000 = 2027-01-15 08:00:00 UTC.
// 2027-01-15 00:00 UTC = 1_800_000_000 - 8 * 3_600 = 1_799_971_200;
// 2027-01-14 00:00 UTC = 1_799_971_200 - 86_400 = 1_799_884_800.
const AS_OF_UTC = 1_799_884_800

const NOT_CONFIGURED = 'fx_provider_not_configured: no FX rate provider is configured'
const UNREACHABLE = 'fx_provider_unreachable: could not reach the rate provider'
const UNSUPPORTED = 'fx_base_unsupported: IDR'
const BAD_RESPONSE = 'fx_provider_bad_response: the rate provider sent an unexpected answer'

/** A Frankfurter body; `rates` is raw JSON text so number spellings survive. */
function body(rates: string, opts: { base?: string; date?: string } = {}): string {
  return `{"amount":1.0,"base":"${opts.base ?? 'IDR'}","date":"${opts.date ?? DATE}","rates":${rates}}`
}

function ok200(rates: string, opts: { base?: string; date?: string } = {}) {
  return { [URL_IDR]: { status: 200, body: body(rates, opts) } }
}

describe.each(BACKENDS)('fx refresh from Frankfurter ($name backend)', (backend) => {
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await resetFakeRates(backend)
    await backend.stop()
  })

  async function addCurrency(code: string, active: boolean): Promise<void> {
    await backend.exec(
      'INSERT INTO currencies (code, name, symbol, decimal_places, is_active) VALUES (?, ?, ?, 2, ?)',
      [code, code, code, active ? 1 : 0]
    )
  }

  async function expectNothingWritten(label: string): Promise<void> {
    expect(await backend.sql('SELECT * FROM fx_rates'), label).toEqual([])
    const n = await backend.sql<{ n: number }>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'fx_rates'"
    )
    expect(n[0]?.n, label).toBe(0)
  }

  it('still fails with fx_provider_not_configured when no http seam is installed', async () => {
    expect(await invokeOutcome(backend, 'fx:refresh', {}, STAFF_WINDOW)).toEqual({
      kind: 'failure',
      message: NOT_CONFIGURED,
    })
  })

  it('writes one row per active non-base currency, audits it, and asks the base-IDR URL (staff may refresh)', async () => {
    await addCurrency('EUR', false)
    await addCurrency('JPY', false)
    await fakeRates(backend, ok200('{"USD":0.0000612,"EUR":0.0000571,"JPY":0.0096}'))

    const res = await backend.invoke('fx:refresh', {}, STAFF_WINDOW)
    expect(res).toEqual({ ok: true, rowsWritten: 1, source: 'frankfurter' })
    expect(await httpGets(backend)).toEqual([URL_IDR])

    const rows = await backend.sql<{ id: string }>(
      'SELECT id, base_currency, quote_currency, rate, as_of_utc, source FROM fx_rates'
    )
    expect(rows).toEqual([
      {
        id: rows[0]?.id,
        base_currency: 'IDR',
        quote_currency: 'USD',
        rate: '0.0000612',
        as_of_utc: AS_OF_UTC,
        source: 'frankfurter',
      },
    ])
    expect(rows[0]?.id).toMatch(/^[A-Za-z0-9_-]{21}$/)

    // Same audit row TS writes today (src/main/fx/handler.ts handleFxRefresh):
    // the actor is the signed-in caller, after = { rowsWritten, source }.
    expect(
      await backend.sql(
        "SELECT actor_user_id, entity, entity_id, action, before_json, after_json FROM audit_log WHERE entity = 'fx_rates'"
      )
    ).toEqual([
      {
        actor_user_id: staffId,
        entity: 'fx_rates',
        entity_id: 'refresh',
        action: 'update',
        before_json: null,
        after_json: '{"rowsWritten":1,"source":"frankfurter"}',
      },
    ])
  })

  it('writes nothing new for the same date, then adds a newly activated currency', async () => {
    await addCurrency('EUR', false)
    await addCurrency('JPY', false)
    await fakeRates(backend, ok200('{"USD":0.0000612,"EUR":0.0000571,"JPY":0.0096}'))
    expect(await backend.invoke('fx:refresh', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      rowsWritten: 1,
      source: 'frankfurter',
    })
    // INSERT OR IGNORE on (base, quote, as_of_utc): the USD row stays as it is.
    expect(await backend.invoke('fx:refresh', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      rowsWritten: 0,
      source: 'frankfurter',
    })
    await backend.exec("UPDATE currencies SET is_active = 1 WHERE code = 'JPY'")
    expect(await backend.invoke('fx:refresh', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      rowsWritten: 1,
      source: 'frankfurter',
    })
    expect(
      await backend.sql(
        'SELECT base_currency, quote_currency, rate, as_of_utc, source FROM fx_rates ORDER BY quote_currency'
      )
    ).toEqual([
      {
        base_currency: 'IDR',
        quote_currency: 'JPY',
        rate: '0.0096',
        as_of_utc: AS_OF_UTC,
        source: 'frankfurter',
      },
      {
        base_currency: 'IDR',
        quote_currency: 'USD',
        rate: '0.0000612',
        as_of_utc: AS_OF_UTC,
        source: 'frankfurter',
      },
    ])
    expect(
      await backend.sql<{ after_json: string }>(
        "SELECT after_json FROM audit_log WHERE entity = 'fx_rates' ORDER BY rowid"
      )
    ).toEqual([
      { after_json: '{"rowsWritten":1,"source":"frankfurter"}' },
      { after_json: '{"rowsWritten":0,"source":"frankfurter"}' },
      { after_json: '{"rowsWritten":1,"source":"frankfurter"}' },
    ])
  })

  it('stores each rate exactly as JS turns the parsed Number into a string, in code order', async () => {
    await addCurrency('EUR', true)
    await addCurrency('GBP', true)
    await addCurrency('JPY', true)
    // Listed out of code order and with spellings that differ from the
    // Number -> string form: 6.12e-5 -> "0.0000612", 15890.50 -> "15890.5",
    // 0.0000001 -> "1e-7", 0.30000000000000004 stays as is.
    await fakeRates(
      backend,
      ok200('{"USD":0.30000000000000004,"JPY":0.0000001,"GBP":15890.50,"EUR":6.12e-5}')
    )
    expect(await backend.invoke('fx:refresh', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      rowsWritten: 4,
      source: 'frankfurter',
    })
    expect(await backend.sql('SELECT quote_currency, rate FROM fx_rates ORDER BY rowid')).toEqual([
      { quote_currency: 'EUR', rate: '0.0000612' },
      { quote_currency: 'GBP', rate: '15890.5' },
      { quote_currency: 'JPY', rate: '1e-7' },
      { quote_currency: 'USD', rate: '0.30000000000000004' },
    ])
  })

  it('fails each bad answer with its exact message and writes nothing', async () => {
    await addCurrency('EUR', false)
    const cases: Array<[string, Parameters<typeof fakeRates>[1], string]> = [
      ['transport error', { error: 'connect ECONNREFUSED' }, UNREACHABLE],
      ['404', { [URL_IDR]: { status: 404, body: '{"message":"not found"}' } }, UNSUPPORTED],
      ['422', { [URL_IDR]: { status: 422, body: '{"message":"invalid base"}' } }, UNSUPPORTED],
      ['500', { [URL_IDR]: { status: 500, body: body('{"USD":0.0000612}') } }, BAD_RESPONSE],
      ['503', { [URL_IDR]: { status: 503, body: 'busy' } }, BAD_RESPONSE],
      ['invalid JSON', { [URL_IDR]: { status: 200, body: 'not json' } }, BAD_RESPONSE],
      ['base mismatch', ok200('{"USD":0.0000612}', { base: 'EUR' }), BAD_RESPONSE],
      ['impossible date', ok200('{"USD":0.0000612}', { date: '2027-02-30' }), BAD_RESPONSE],
      ['date not ISO', ok200('{"USD":0.0000612}', { date: '14-01-2027' }), BAD_RESPONSE],
      ['rate 0', ok200('{"USD":0}'), BAD_RESPONSE],
      ['negative rate', ok200('{"USD":-0.0000612}'), BAD_RESPONSE],
      ['rate as a string', ok200('{"USD":"0.0000612"}'), BAD_RESPONSE],
      ['rate null', ok200('{"USD":null}'), BAD_RESPONSE],
      // "any rate": a bad value for an inactive currency also fails.
      ['bad rate of an inactive currency', ok200('{"USD":0.0000612,"EUR":0}'), BAD_RESPONSE],
      ['only inactive currencies', ok200('{"EUR":0.0000571}'), UNSUPPORTED],
      ['empty rates', ok200('{}'), UNSUPPORTED],
    ]
    for (const [label, answers, message] of cases) {
      await fakeRates(backend, answers)
      const outcome = await invokeOutcome(backend, 'fx:refresh', {}, STAFF_WINDOW)
      expect(outcome, label).toEqual({ kind: 'failure', message })
      expect(await httpGets(backend), label).toEqual([URL_IDR])
      await expectNothingWritten(label)
    }
  })

  it('keeps the authenticated policy: a window with no session is refused', async () => {
    await fakeRates(backend, ok200('{"USD":0.0000612}'))
    const res = await backend.invoke('fx:refresh', {}, 9)
    expect({ ok: res.ok, code: res.code }).toEqual({ ok: false, code: 'UNAUTHENTICATED' })
    expect(await httpGets(backend)).toEqual([])
    await expectNothingWritten('anonymous')
  })
})
