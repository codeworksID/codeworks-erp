/**
 * Parity kit — the HTTP seam `fx:refresh` reads exchange rates through
 * (design D10, plan global-ready).
 *
 * TypeScript side: `fakeRates` installs a fake through the injection point
 * `setFxHttpGet` (src/main/fx/rates.ts). The fake answers each URL from the
 * given table, or rejects with the given error text, and records every URL
 * it was asked for. `resetFakeRates` puts the seam back to null (no
 * provider); call it in `afterEach`, because vitest keeps the module (and
 * so the seam) for the whole test file.
 *
 * Rust side: the bridge op `setHost` gains
 *   httpResponses: { "<url>": { status: number, body: string } }
 *   httpError:     string   ('' = no transport error)
 * A URL with no entry answers Err("not_configured"). `hostCalls` gains
 *   httpGets: string[]      every URL requested since the last setHost.
 * `setHost` replaces every host answer, so the dialog answers go back to
 * their defaults (cancelled), which no FX test uses.
 */
import { type Backend, bridgeRequest } from './harness'

export interface FakeHttpResponse {
  readonly status: number
  readonly body: string
}

/** URL → answer, or a transport failure for every request. */
export type FakeRates = Readonly<Record<string, FakeHttpResponse>> | { readonly error: string }

const tsState = { gets: [] as string[] }

function isError(answers: FakeRates): answers is { readonly error: string } {
  return typeof (answers as { error?: unknown }).error === 'string'
}

/** Make every following rate lookup of `backend` answer from `answers`. */
export async function fakeRates(backend: Backend, answers: FakeRates): Promise<void> {
  const responses = isError(answers) ? {} : answers
  const error = isError(answers) ? answers.error : ''
  if (backend.name === 'rust') {
    await bridgeRequest('setHost', { httpResponses: responses, httpError: error })
    return
  }
  tsState.gets = []
  const rates = await import('../../src/main/fx/rates')
  rates.setFxHttpGet(async (url: string) => {
    tsState.gets.push(url)
    if (error !== '') throw new Error(error)
    const answer = responses[url]
    if (answer === undefined) throw new Error('not_configured')
    return { status: answer.status, body: answer.body }
  })
}

/** TypeScript only: remove the fake (the seam is null again). No-op for rust. */
export async function resetFakeRates(backend: Backend): Promise<void> {
  if (backend.name === 'rust') return
  tsState.gets = []
  const rates = await import('../../src/main/fx/rates')
  // Optional call: the legacy test in fx-refresh.test.ts must still run
  // before the seam exists.
  rates.setFxHttpGet?.(null)
}

/** Every URL requested since the last `fakeRates`, in call order. */
export async function httpGets(backend: Backend): Promise<string[]> {
  if (backend.name === 'rust') {
    const calls = (await bridgeRequest('hostCalls', {})) as { httpGets: string[] }
    return calls.httpGets
  }
  return [...tsState.gets]
}
