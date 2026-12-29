import { expect, it } from 'vitest'
import { isPlausibleNik, toNpwp16, unitCodeForUom } from '../src/shared/efaktur'

it('identity helpers', () => {
  expect(toNpwp16('01.234.567.8-901.000')).toBe('0012345678901000')
  expect(toNpwp16('1091031210912281')).toBe('1091031210912281')
  expect(toNpwp16('123')).toBeNull()
  expect(isPlausibleNik('3171011508850001')).toBe(true)
  expect(isPlausibleNik('3171015508850001')).toBe(true) // women: day + 40
  expect(isPlausibleNik('0971011508850001')).toBe(false) // province
  expect(isPlausibleNik('3171013208850001')).toBe(false) // day 32
  expect(isPlausibleNik('3171011508850000')).toBe(false) // serial
  expect(unitCodeForUom(' PCS ')).toBe('UM.0021')
  expect(unitCodeForUom('rim')).toBeNull()
})
