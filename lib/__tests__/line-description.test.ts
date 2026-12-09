import { describe, expect, it } from 'vitest'
import { cleanEvoDescription, descriptionsByProduct, kilosFromDescription, lineDisplayName } from '../line-description'

describe('cleanEvoDescription', () => {
  it('quita los espacios sobrantes y conserva el texto de EVO', () => {
    expect(cleanEvoDescription('Kg.Tubos Estr.L.F.0.9mm 15x15 c/ Ud: 31.200 ')).toBe('Kg.Tubos Estr.L.F.0.9mm 15x15 c/ Ud: 31.200')
    expect(cleanEvoDescription('CH.SINUSOIDAL  CINC.25 X 5,5 M')).toBe('CH.SINUSOIDAL CINC.25 X 5,5 M')
  })
  it('vacía o ausente → null', () => {
    expect(cleanEvoDescription('   ')).toBeNull()
    expect(cleanEvoDescription(undefined)).toBeNull()
    expect(cleanEvoDescription(12)).toBeNull()
  })
})

describe('lineDisplayName', () => {
  it('usa la descripción de EVO si la hay', () => {
    expect(lineDisplayName({ evo_description: 'Kg.Tubos c/ Ud: 31.200' }, { name: 'Kg.Tubos', code: 'CUA' })).toBe('Kg.Tubos c/ Ud: 31.200')
  })
  it('si no, el nombre del producto y luego el código', () => {
    expect(lineDisplayName({ evo_description: null }, { name: 'Chapa', code: 'AC' })).toBe('Chapa')
    expect(lineDisplayName(null, { code: 'AC' })).toBe('AC')
  })
})

describe('descriptionsByProduct', () => {
  it('se queda con la primera descripción de cada producto', () => {
    const m = descriptionsByProduct([
      { product_id: 'a', evo_description: null },
      { product_id: 'a', evo_description: 'uno' },
      { product_id: 'a', evo_description: 'dos' },
      { product_id: 'b', evo_description: 'tres' },
    ])
    expect(m.get('a')).toBe('uno')
    expect(m.get('b')).toBe('tres')
  })
})

describe('kilosFromDescription', () => {
  it('saca los kilos que van detrás de «Ud:»', () => {
    expect(kilosFromDescription('PERFIL C GALVA 80*40*2,0mmX6M Ud: 160.000')).toBe(160)
    expect(kilosFromDescription('Kg.Tubos Estr.L.F.0.9mm 15x15 c/ Ud: 2.400')).toBe(2.4)
    expect(kilosFromDescription('Tornillo 14X2"X1000 c/Arandela AR-14 Ud: 0.300')).toBe(0.3)
    expect(kilosFromDescription('Kg.Ch.Galv.lisa 27 1,22x2,44 c/ Ud: 153.410 ')).toBe(153.41)
  })
  it('sin «Ud:» no hay kilos', () => {
    expect(kilosFromDescription('CH.SINUSOIDAL CINC.25 X 5,5 M')).toBeNull()
    expect(kilosFromDescription(null)).toBeNull()
    expect(kilosFromDescription('Algo Ud: ')).toBeNull()
  })
  it('un número que no se entiende no se adivina', () => {
    expect(kilosFromDescription('Algo Ud: 1,200.000')).toBeNull()
    expect(kilosFromDescription('Algo Ud: 0.000')).toBeNull()
  })
})
