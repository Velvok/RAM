import { describe, expect, it } from 'vitest'
import { formatQty, hasDecimals, lineUnits, round3 } from '../quantity'

describe('lineUnits', () => {
  it('no redondea lo que se vende por kilo (0,3 sigue siendo 0,3)', () => {
    expect(lineUnits({ units: null, quantity: 0.3 })).toBe(0.3)
    expect(lineUnits({ units: null, quantity: '0.40' })).toBe(0.4)
  })
  it('las unidades enteras siguen igual', () => {
    expect(lineUnits({ units: null, quantity: 13 })).toBe(13)
    expect(lineUnits({ units: null, quantity: '10.00' })).toBe(10)
  })
  it('en chapas manda units (quantity va en metros)', () => {
    expect(lineUnits({ units: 4, quantity: 17.6 })).toBe(4)
  })
  it('sin cantidad → 0', () => {
    expect(lineUnits({ units: null, quantity: null })).toBe(0)
  })
})

describe('round3 / hasDecimals / formatQty', () => {
  it('limpia la coma flotante', () => {
    expect(round3(0.1 + 0.2)).toBe(0.3)
  })
  it('detecta cantidades con decimales', () => {
    expect(hasDecimals(0.3)).toBe(true)
    expect(hasDecimals(13)).toBe(false)
    expect(hasDecimals(3519.2)).toBe(true)
  })
  it('formato argentino', () => {
    expect(formatQty(0.3)).toBe('0,3')
    expect(formatQty(13)).toBe('13')
    expect(formatQty(3519.2)).toBe('3519,2'.replace('3519', '3.519'))
  })
})
