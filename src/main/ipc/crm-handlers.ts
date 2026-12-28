/** Handlers for the CRM channels (`crm:`). Visibility is checked in the services. */
import { completeActivity, deleteActivity, listActivities, saveActivity } from '../crm/activities'
import { deleteDeal, getDeal, listDeals, loseDeal, moveDeal, saveDeal, winDeal } from '../crm/deals'
import { deleteLead, listLeads, saveLead } from '../crm/leads'
import { listStages, saveStages } from '../crm/stages'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function crmHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'crm:listStages': wrap((d: Req) => ({ ok: true, stages: listStages(d) })),
    'crm:saveStages': wrap((d: Req) => ({ ok: true, stages: saveStages(d) })),
    'crm:listLeads': wrap((d: Req) => ({ ok: true, leads: listLeads(d) })),
    'crm:saveLead': wrap((d: Req) => ({ ok: true, lead: saveLead(d) })),
    'crm:deleteLead': wrap((d: Req) => {
      deleteLead(d.id)
      return { ok: true }
    }),
    'crm:listDeals': wrap((d: Req) => ({ ok: true, deals: listDeals(d) })),
    'crm:getDeal': wrap((d: Req) => ({ ok: true, deal: getDeal(d.id) })),
    'crm:saveDeal': wrap((d: Req) => ({ ok: true, deal: saveDeal(d) })),
    'crm:moveDeal': wrap((d: Req) => ({ ok: true, deal: moveDeal(d) })),
    'crm:winDeal': wrap((d: Req) => ({ ok: true, ...winDeal(d) })),
    'crm:loseDeal': wrap((d: Req) => ({ ok: true, deal: loseDeal(d) })),
    'crm:deleteDeal': wrap((d: Req) => {
      deleteDeal(d.id)
      return { ok: true }
    }),
    'crm:listActivities': wrap((d: Req) => ({ ok: true, activities: listActivities(d) })),
    'crm:saveActivity': wrap((d: Req) => ({ ok: true, activity: saveActivity(d) })),
    'crm:completeActivity': wrap((d: Req) => ({ ok: true, activity: completeActivity(d) })),
    'crm:deleteActivity': wrap((d: Req) => {
      deleteActivity(d.id)
      return { ok: true }
    }),
  }
}
