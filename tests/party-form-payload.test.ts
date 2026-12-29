/** Customer / supplier form: emptying a contact field on an edit clears it. */
import { describe, expect, it } from 'vitest'
import { buildPartyPayload } from '../src/renderer/pages/masters/PartyFormDialog'

const draft = {
  code: 'C-1',
  name: 'Anna',
  email: ' ',
  phone: '',
  address: '',
  defaultCurrency: '',
  taxId: '',
  paymentTermsDays: '',
} as Parameters<typeof buildPartyPayload>[0]

describe('buildPartyPayload', () => {
  it('sends emptied contact fields on an edit, and leaves them out on create', () => {
    expect(buildPartyPayload({ ...draft, id: 'x' }, 'supplier')).toMatchObject({
      email: '',
      phone: '',
      address: '',
    })
    expect(buildPartyPayload(draft, 'supplier')).toEqual({ code: 'C-1', name: 'Anna' })
  })

  it('sends an emptied tax ID on an edit, so it can be removed', () => {
    for (const kind of ['customer', 'supplier'] as const) {
      expect(buildPartyPayload({ ...draft, id: 'x', taxId: ' ' }, kind)).toHaveProperty('taxId', '')
      expect(buildPartyPayload(draft, kind)).not.toHaveProperty('taxId')
    }
  })
})
