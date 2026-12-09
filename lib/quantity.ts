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

// --- Artículos por peso (EVO manda «Ud: N» en la descripción) ---
// RAM carga el pedido en unidades físicas (10 perfiles) y EVO calcula los kilos
// (160). El stock de esos artículos va en kilos, así que la línea y su
// preparación se guardan en kilos, con el peso de cada unidad al lado
// (evo_unit_weight) para enseñar y avisar a EVO en unidades.

/**
 * Cantidad con la que se guarda un artículo del pedido de EVO. Con kilos (y sin
 * ser una pieza de corte) son los kilos y el peso por unidad; si no, la cantidad
 * tal cual. Si los kilos coinciden con la cantidad (tornillos: 0,3 y «Ud: 0.300»)
 * ya venía en kilos y no hay unidades que guardar.
 */
export function evoItemQuantity(
  cantidad: number | string,
  kilos: number | null,
  isCut: boolean
): { quantity: number; unitWeight: number | null } {
  const units = Number(cantidad) || 0
  if (isCut || !kilos || kilos <= 0 || units <= 0 || round3(kilos) === round3(units)) {
    return { quantity: units, unitWeight: null }
  }
  return { quantity: round3(kilos), unitWeight: Math.round((kilos / units) * 1e6) / 1e6 }
}

/** Cantidad para enseñar con su medida: «160 kg» si la línea va por peso; si no, «10». */
export function formatLineQty(quantity: number | string | null | undefined, unitWeight?: number | string | null): string {
  const text = formatQty(Number(quantity) || 0)
  return Number(unitWeight) > 0 ? `${text} kg` : text
}

/** Unidades físicas de una cantidad guardada en kilos. Sin peso por unidad, la misma cantidad. */
export function physicalUnits(quantity: number | string | null | undefined, unitWeight?: number | string | null): number {
  const q = Number(quantity) || 0
  const w = Number(unitWeight) || 0
  if (w <= 0) return round3(q)
  const units = q / w
  // Los kilos van con 3 decimales: 4 unidades pueden salir como 3,99997
  const whole = Math.round(units)
  return Math.abs(units - whole) < 0.005 ? whole : round3(units)
}

/**
 * Kilos de `units` unidades físicas, sin pasarse de lo que queda. Las últimas
 * unidades se llevan el resto, para que los parciales sumen el total exacto.
 */
export function kilosForUnits(units: number, unitWeight: number | string | null | undefined, remaining: number): number {
  const left = round3(remaining)
  const w = Number(unitWeight) || 0
  if (w <= 0) return Math.min(round3(units), left)
  if (units >= physicalUnits(left, w)) return left
  return Math.min(round3(units * w), left)
}
