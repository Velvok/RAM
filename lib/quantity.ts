// Cantidades de pedido tal como las manda EVO. Casi todo va en unidades enteras,
// pero lo que se vende por kilo (tornillos, p. ej.) llega con decimales (0,3):
// no se redondea, solo se limpia el error de coma flotante a 3 decimales.

export const round3 = (v: number) => Math.round((Number(v) || 0) * 1000) / 1000

/** Unidades aprobadas de una línea: `units` si la línea es de chapa (quantity en metros), si no la cantidad de EVO. */
export function lineUnits(line: { units?: number | string | null; quantity?: number | string | null }): number {
  const units = Number(line.units) || 0
  return units > 0 ? round3(units) : round3(Number(line.quantity))
}

/** ¿La cantidad tiene decimales? (venta por kilo) */
export const hasDecimals = (v: number) => Math.abs(round3(v) - Math.round(v)) > 0

/** Cantidad para enseñar: «13», «0,3», «1.250,5» (formato argentino, hasta 3 decimales). */
export function formatQty(v: number): string {
  return new Intl.NumberFormat('es-AR', { maximumFractionDigits: 3 }).format(round3(v))
}
