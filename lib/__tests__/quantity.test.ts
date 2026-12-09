import { describe, expect, it } from 'vitest'
import { evoItemQuantity, formatQty, hasDecimals, kilosForUnits, lineUnits, physicalUnits, round3 } from '../quantity'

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

describe('artículos por peso («Ud:»)', () => {
  it('con kilos, la línea se guarda en kilos y con el peso por unidad', () => {
    expect(evoItemQuantity(10, 160, false)).toEqual({ quantity: 160, unitWeight: 16 })
    expect(evoItemQuantity(13, 31.2, false)).toEqual({ quantity: 31.2, unitWeight: 2.4 })
    expect(evoItemQuantity(15, 153.41, false)).toEqual({ quantity: 153.41, unitWeight: 10.227333 })
  })
  it('sin kilos queda igual que antes', () => {
    expect(evoItemQuantity(7, null, false)).toEqual({ quantity: 7, unitWeight: null })
    expect(evoItemQuantity('0.3', null, false)).toEqual({ quantity: 0.3, unitWeight: null })
  })
  it('si la cantidad ya son los kilos (tornillos), no hay unidades', () => {
    expect(evoItemQuantity(0.3, 0.3, false)).toEqual({ quantity: 0.3, unitWeight: null })
  })
  it('las piezas de corte siguen en unidades aunque llegaran kilos', () => {
    expect(evoItemQuantity(4, 60, true)).toEqual({ quantity: 4, unitWeight: null })
  })
  it('vuelve de kilos a unidades sin decimales sueltos', () => {
    expect(physicalUnits(160, 16)).toBe(10)
    expect(physicalUnits(153.41, 10.227333)).toBe(15)
    expect(physicalUnits(40.909, 10.227333)).toBe(4)
    expect(physicalUnits(7, null)).toBe(7)
    expect(physicalUnits(0.3, null)).toBe(0.3)
  })
  it('los parciales suman el total exacto', () => {
    const w = 10.227333
    let left = 153.41
    let sum = 0
    for (const units of [4, 4, 4, 3]) {
      const kg = kilosForUnits(units, w, left)
      sum = round3(sum + kg)
      left = round3(left - kg)
    }
    expect(sum).toBe(153.41)
    expect(left).toBe(0)
  })
  it('no se pasa de lo que queda y sin peso trabaja en unidades', () => {
    expect(kilosForUnits(99, 16, 48)).toBe(48)
    expect(kilosForUnits(4, 16, 160)).toBe(64)
    expect(kilosForUnits(3, null, 10)).toBe(3)
    expect(kilosForUnits(30, null, 10)).toBe(10)
  })
})
