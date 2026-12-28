/**
 * Handlers for landed costs (`landedCosts:*`).
 */
import {
  createLandedCost,
  deleteLandedCost,
  getLandedCost,
  listLandedCosts,
  postLandedCost,
  updateLandedCost,
  voidLandedCost,
} from '../stock/landed-costs'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function landedCostsHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'landedCosts:list': wrap((d: Req) => ({
      ok: true,
      landedCosts: listLandedCosts(d.status),
    })),
    'landedCosts:get': wrap((d: Req) => ({
      ok: true,
      landedCost: getLandedCost(d.id),
    })),
    'landedCosts:create': wrap((d: Req) => ({
      ok: true,
      landedCost: createLandedCost({
        issuedAtUtc: d.issuedAtUtc,
        method: d.method,
        targetType: d.targetType,
        targetId: d.targetId,
        charges: d.charges,
        note: d.note,
      }),
    })),
    'landedCosts:update': wrap((d: Req) => ({
      ok: true,
      landedCost: updateLandedCost({
        id: d.id,
        issuedAtUtc: d.issuedAtUtc,
        method: d.method,
        targetType: d.targetType,
        targetId: d.targetId,
        charges: d.charges,
        note: d.note,
      }),
    })),
    'landedCosts:delete': wrap((d: Req) => {
      deleteLandedCost(d.id)
      return { ok: true }
    }),
    'landedCosts:post': wrap((d: Req) => ({
      ok: true,
      landedCost: postLandedCost(d.id),
    })),
    'landedCosts:void': wrap((d: Req) => ({
      ok: true,
      landedCost: voidLandedCost(d.id),
    })),
  }
}
