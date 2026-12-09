'use server'

import { requireAdmin, requireStaff, requireOrderDeleter } from '@/lib/auth/guards'
import { reservationsToRelease } from '@/lib/order-cancel'
import { revalidatePath } from 'next/cache'
import { unstable_noStore } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/server'
import { revalidateOrders, revalidateStock, revalidateOrderStatus } from '@/lib/revalidate'
import { notifyPedidoCompletado } from '@/lib/ram-outbound'
import { extractSizeFromCode } from '@/lib/product-utils'
import { lineUnits, lineUnitsUpdate } from '@/lib/order-modification'
import { formatQty } from '@/lib/quantity'
import { UserError, userMessage } from '@/lib/user-error'
import { proposePlan } from '@/lib/sheet-plan'
import { changeReservation } from '@/lib/cut-reservations'

export async function getOrders() {
  await requireAdmin()

  // Deshabilitar caché del servidor para obtener siempre datos frescos
  unstable_noStore()
  
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('orders')
    .select(`
      *,
      client:clients(*),
      lines:order_lines(*, product:products(*)),
      cut_orders:cut_orders!cut_orders_order_id_fkey(status, quantity_requested, quantity_cut, material_base_id),
      preparation_items(status, quantity_requested, quantity_prepared, assigned_inventory_id)
    `)
    .order('created_at', { ascending: false })

  if (error) throw error
  return data
}

export async function getOrderById(id: string) {
  await requireStaff()

  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('orders')
    .select(`
      *,
      client:clients(*),
      lines:order_lines(*, product:products(*)),
      cut_orders:cut_orders!cut_orders_order_id_fkey(
        *,
        product:products!cut_orders_product_id_fkey(*),
        material_base:products!cut_orders_material_base_id_fkey(*),
        assigned_operator:users!cut_orders_assigned_to_fkey(*)
      ),
      preparation_items(
        *,
        product:products(*),
        assigned_inventory:inventory(*, product:products(*)),
        assigned_operator:users(*)
      )
    `)
    .eq('id', id)
    .limit(1)

  if (error) throw error
  if (!data || data.length === 0) return null
  
  return data[0]
}

/**
 * "Eliminar pedido": lo deja cancelado (no se borra, queda su historial).
 * Libera la reserva de lo no entregado, también de lo ya cortado o preparado
 * (vuelve a stock disponible), y descarta los envíos a EVO que tenga en cola:
 * quien lo elimina aquí lo elimina también en EVO. La planta deja de verlo y
 * rechaza lo que le llegue de él.
 */
export async function cancelOrder(orderId: string) {
  const actor = await requireOrderDeleter()

  const supabase = createAdminClient()

  const { data: order, error: fetchError } = await supabase
    .from('orders')
    .select(`
      id, order_number, evo_order_id, status,
      cut_orders:cut_orders!cut_orders_order_id_fkey(id, product_id, material_base_id, quantity_requested, quantity_cut, quantity_delivered, pieces_per_sheet, reassigned_from_order_id, reassigned_quantity),
      preparation_items(id, assigned_inventory_id, quantity_requested, quantity_delivered)
    `)
    .eq('id', orderId)
    .maybeSingle()

  if (fetchError) throw new UserError('No se pudo leer el pedido')
  if (!order) throw new UserError('El pedido no existe')
  if (order.status === 'entregado') throw new UserError('No se puede eliminar un pedido ya entregado')
  if (order.status === 'cancelado') throw new UserError('Este pedido ya está eliminado')

  const cuts = (order.cut_orders || []) as any[]
  const preps = (order.preparation_items || []) as any[]

  // 1. Primero el estado, y es la llave: solo sigue quien consigue el cambio
  //    (dos clics o dos personas a la vez no liberan el stock dos veces). Desde
  //    aquí la planta ya no puede registrar nada en él.
  const { data: changed, error: statusError } = await supabase
    .from('orders')
    .update({ status: 'cancelado', updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('status', order.status)
    .select('id')
  if (statusError) throw new UserError('No se pudo eliminar el pedido')
  if (!changed?.length) throw new UserError('El pedido acaba de cambiar. Recarga la página y vuelve a intentarlo.')

  // 2. Liberar la reserva
  // Chapa base (lo pendiente de cortar) y producto pedido (lo ya cortado)
  const materialIds = [...new Set(cuts.flatMap(c => [c.material_base_id, c.product_id]).filter(Boolean))]
  const inventoryByProduct = new Map<string, string>()
  if (materialIds.length > 0) {
    const { data: inv } = await supabase.from('inventory').select('id, product_id').in('product_id', materialIds)
    for (const i of inv || []) inventoryByProduct.set(i.product_id, i.id)
  }
  // Lo cedido a otros pedidos por reasignación sigue reservado para ellos
  const { data: given } = await supabase
    .from('cut_orders')
    .select('product_id, reassigned_quantity')
    .eq('reassigned_from_order_id', orderId)
    .neq('order_id', orderId)
  // Son piezas ya cortadas: están reservadas en el producto de la pieza
  const givenIds = [...new Set((given || []).map(g => g.product_id).filter(id => id && !inventoryByProduct.has(id)))]
  if (givenIds.length > 0) {
    const { data: inv } = await supabase.from('inventory').select('id, product_id').in('product_id', givenIds)
    for (const i of inv || []) inventoryByProduct.set(i.product_id, i.id)
  }
  const outgoing = new Map<string, number>()
  for (const g of given || []) {
    const invId = g.product_id ? inventoryByProduct.get(g.product_id) : null
    if (invId) outgoing.set(invId, (outgoing.get(invId) || 0) + (Number(g.reassigned_quantity) || 0))
  }
  const releases = reservationsToRelease(cuts, preps, inventoryByProduct, outgoing)
  const warnings: string[] = []
  const userId = actor.kind === 'admin' ? actor.userId : null
  for (const [inventoryId, amount] of releases) {
    const { data: current } = await supabase.from('inventory').select('product_id, stock_reservado').eq('id', inventoryId).maybeSingle()
    const { error } = await supabase.rpc('unreserve_stock', { p_inventory_id: inventoryId, p_quantity: amount })
    if (error) { warnings.push(`No se pudo liberar la reserva de ${amount} uds`); continue }
    if (current) {
      await supabase.from('stock_movements').insert({
        product_id: current.product_id,
        movement_type: 'liberacion',
        quantity: -amount,
        stock_before: current.stock_reservado || 0,
        stock_after: Math.max(0, (current.stock_reservado || 0) - amount),
        reference_id: orderId,
        reference_type: 'order',
        user_id: userId,
        notes: `Reserva liberada al eliminar el pedido ${order.order_number}`,
      })
    }
  }
  await supabase
    .from('stock_reservations')
    .update({ is_active: false, released_at: new Date().toISOString() })
    .eq('order_id', orderId)
    .eq('is_active', true)

  // 3. Descartar lo que quedaba por enviar a EVO de este pedido (el que ya
  //    está enviado esperando confirmación se deja terminar)
  const relatedIds = [orderId, ...cuts.map(c => c.id), ...preps.map(p => p.id)]
  const discard = { status: 'cancelled', error_message: 'Descartado: pedido eliminado en RAM', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() }
  const { data: byEntity } = await supabase
    .from('outbound_events')
    .update(discard)
    .in('status', ['pending', 'failed'])
    .in('related_entity_id', relatedIds)
    .select('id')
  let discarded = byEntity?.length || 0
  if (order.evo_order_id) {
    const { data: byPedido } = await supabase
      .from('outbound_events')
      .update(discard)
      .in('status', ['pending', 'failed'])
      .eq('payload->>id_pedido', String(order.evo_order_id))
      .select('id')
    discarded += byPedido?.length || 0
  }

  const { data: who } = userId ? await supabase.from('users').select('full_name, email').eq('id', userId).maybeSingle() : { data: null }
  // user_id de este log apunta a auth.users (no a users): quién lo hizo va en el texto
  const { error: logError } = await supabase.from('order_activity_log').insert({
    order_id: orderId,
    activity_type: 'cancelled',
    description: `Pedido eliminado (queda cancelado)${who ? ` por ${who.full_name || who.email}` : ''}`,
    metadata: {
      previous_status: order.status,
      released: Object.fromEntries(releases),
      outbound_discarded: discarded,
      warnings,
    },
  })
  if (logError) console.error('No se pudo registrar la eliminación en el historial:', logError.message)

  revalidateOrders(orderId)
  revalidateStock()
  return { success: true, released: [...releases.values()].reduce((a, b) => a + b, 0), discarded, warnings }
}

// verifyPayment eliminada - Los pedidos ya vienen con pago verificado

// Aprobar pedido EN PAUSA (sin asignar stock automáticamente)
export async function approveOrderOnHold(orderId: string) {
  await requireAdmin()

  const supabase = createAdminClient()

  // Obtener usuario actual (admin)
  const { data: { user } } = await supabase.auth.getUser()

  // Obtener el pedido con sus líneas
  const { data: orderData, error: orderError } = await supabase
    .from('orders')
    .select('*, order_lines(*, product:products(*))')
    .eq('id', orderId)
    .limit(1)

  if (orderError) throw orderError
  if (!orderData || orderData.length === 0) {
    throw new UserError('Pedido no encontrado')
  }
  const order = orderData[0]

  // Verificar que el pedido esté en estado 'nuevo'
  if (order.status !== 'nuevo') {
    throw new UserError('Solo se pueden aprobar pedidos en estado "nuevo"')
  }

  const errors: string[] = []

  // Crear órdenes de corte para CHAPAS y preparation_items para ARTÍCULOS NORMALES (SIN asignar stock)
  for (const line of order.order_lines) {
    // Cantidad de unidades que pide el cliente
    const units = lineUnits(line) || 1

    await createLineFulfillmentWhereStock(supabase, orderId, line, units, user?.id, errors)

    // Pequeño delay para evitar duplicados en el timestamp
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // Actualizar estado del pedido a "aprobado_en_pausa"
  await supabase
    .from('orders')
    .update({ 
      status: 'aprobado_en_pausa',
      approved_at: new Date().toISOString(),
      approved_by: user?.id || null
    })
    .eq('id', orderId)

  // Si al final todas las líneas tenían stock, el pedido no se queda en pausa
  const { checkAndActivateOrderOnHold } = await import('./stock-management')
  await checkAndActivateOrderOnHold(orderId)

  // Revalidar rutas de pedidos y stock
  revalidatePath('/admin', 'layout')
  revalidatePath('/admin/pedidos', 'layout')
  revalidatePath(`/admin/pedidos/${orderId}`)
  revalidateOrders(orderId)
  revalidateStock()

  return {
    success: true,
    message: 'Pedido aprobado en pausa: reservado lo que tiene stock; el resto se asigna a mano.'
  }
}

// Aprobación en pausa de una línea: si tiene stock se asigna y reserva como en
// una aprobación normal; si no, se crea sin asignar para hacerlo a mano.
async function createLineFulfillmentWhereStock(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
  line: any,
  units: number,
  userId: string | undefined,
  errors: string[]
): Promise<boolean> {
  // Chapas: se asigna lo que se pueda cubrir y el resto queda sin chapa
  const { isChapaProduct } = await import('@/lib/product-utils')
  if (isChapaProduct(line.product?.code || '', line.product?.category, line.product?.name)) {
    return createLineFulfillment(supabase, orderId, line, units, userId, errors, true)
  }
  const noStock: string[] = []
  await checkLineStock(supabase, line, units, noStock)
  return noStock.length > 0
    ? createLineFulfillmentOnHold(supabase, orderId, line, units, errors)
    : createLineFulfillment(supabase, orderId, line, units, userId, errors)
}

// Chapas disponibles para una línea y la propuesta del sistema para cortarla
// (lib/sheet-plan.ts). `byId` da el inventario y el producto de cada tramo.
async function planChapaLine(line: any, units: number) {
  const { getAvailableStock } = await import('./get-available-stock')
  const code: string = line.product?.code || ''
  const pieceLength = extractSizeFromCode(code) || Number(line.product?.length_meters) || Number(line.length_meters) || 0
  const stock = await getAvailableStock(code)
  const byId = new Map(stock.map(item => [item.id as string, {
    id: item.id as string,
    product_id: item.product_id as string,
    code: item.product?.code || '',
    length: extractSizeFromCode(item.product?.code || ''),
    available: Number(item.stock_disponible) || 0,
  }]))
  // Sin largo conocido solo sirve el mismo producto, una pieza por chapa
  const candidates = pieceLength > 0
    ? [...byId.values()]
    : [...byId.values()].filter(c => c.product_id === line.product_id).map(c => ({ ...c, length: 1 }))
  return { plan: proposePlan(units, pieceLength > 0 ? pieceLength : 1, candidates), byId, pieceLength }
}

// Crea la orden de corte (chapas) o el preparation_item (artículos normales)
// para `units` unidades de la línea SIN asignar ni reservar stock (aprobación en
// pausa). Los errores se añaden a `errors`. Devuelve false si no se creó nada.
async function createLineFulfillmentOnHold(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
  line: any,
  units: number,
  errors: string[]
): Promise<boolean> {
  // Identificar si es chapa usando la tabla de productos de corte (isChapaProduct)
  const { isChapaProduct } = await import('@/lib/product-utils')
  const isChapa = isChapaProduct(
    line.product?.code || '',
    line.product?.category,
    line.product?.name
  )

  console.log(`\n🔍 Procesando línea (EN PAUSA):`, {
    product_name: line.product?.name,
    product_code: line.product?.code,
    product_category: line.product?.category,
    isChapa,
    units
  })

  if (isChapa) {
    // ========== CHAPAS: Crear orden de corte SIN asignar stock ==========
    console.log(`📋 Línea (CHAPA - EN PAUSA): ${line.product?.name}, Unidades: ${units}`)

    // Tamaño de cada pieza (extraído del código del producto)
    const productSize = extractSizeFromCode(line.product?.code || '') ||
                       line.product?.length_meters ||
                       line.length_meters ||
                       0 // sin largo conocido (line.quantity son unidades, no metros)

    // Crear UNA orden de corte agrupada para todas las unidades
    const cutNumber = `CUT-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`

    // Crear la orden de corte AGRUPADA (SIN STOCK ASIGNADO)
    const { error: cutError } = await supabase
      .from('cut_orders')
      .insert({
        cut_number: cutNumber,
        order_id: orderId,
        order_line_id: line.id,
        product_id: line.product_id,
        quantity_requested: units,
        quantity_cut: 0,
        status: 'pendiente',
        evo_item_number: line.evo_item_number || null,
        // NO asignamos material_base_id ni material_base_quantity
      })

    if (cutError) {
      console.error('Error creando orden de corte:', cutError)
      { console.error('Error creando orden de corte:', cutError.message); errors.push(`No se pudo crear la orden de corte de ${line.product?.name || 'una línea'}`) }
      return false
    }

    console.log(`✅ Orden de corte creada EN PAUSA: ${cutNumber} - ${units} unidades de ${productSize}m (sin stock asignado)`)
    return true
  }

  // ========== ARTÍCULOS NORMALES: Crear preparation_item SIN reservar stock ==========
  console.log(`📦 Línea (ARTÍCULO NORMAL - EN PAUSA): ${line.product?.name}, Unidades: ${units}`)
  console.log(`   → Código: ${line.product?.code}`)
  console.log(`   → Product ID: ${line.product_id}`)
  console.log(`   → Order Line ID: ${line.id}`)

  try {
    const { createPreparationItem } = await import('./preparation')
    console.log(`   → Llamando a createPreparationItem...`)
    const result = await createPreparationItem(orderId, line.id, line.product_id, units, false, line.evo_item_number || null, line.evo_unit_weight) // false = no reservar stock
    console.log(`✅ Preparation item creado (sin stock reservado):`, result)
    return true
  } catch (prepError: any) {
    console.error('❌ Error creando preparation_item:', prepError)
    console.error('   Stack:', prepError.stack)
    { console.error('Error creando preparation_item:', prepError.message); errors.push(`No se pudo crear la preparación de ${line.product?.name || 'un artículo'}`) }
    return false
  }
}

// Comprueba que hay stock disponible para `units` unidades de la línea.
// Añade el error a `errors` si no lo hay.
async function checkLineStock(
  supabase: ReturnType<typeof createAdminClient>,
  line: any,
  units: number,
  errors: string[]
) {
  const { isChapaProduct } = await import('@/lib/product-utils')
  const isChapa = isChapaProduct(
    line.product?.code || '',
    line.product?.category,
    line.product?.name
  )

  if (isChapa) {
    // Chapas: sirve cualquier chapa de la familia de la que salgan las piezas
    // (del largo exacto o más larga, varias piezas por chapa)
    const { plan } = await planChapaLine(line, units)
    if (plan.uncovered > 0) {
      errors.push(`No hay stock suficiente para ${line.product?.name} (${line.product?.code}). Faltan chapas para ${plan.uncovered} de ${units}. Sugiero aprobar el pedido en pausa.`)
    }
  } else {
    // Para artículos normales, verificar que hay stock disponible del producto exacto
    const { data: inventory } = await supabase
      .from('inventory')
      .select('stock_disponible')
      .eq('product_id', line.product_id)
      .limit(1)
      .maybeSingle()

    const stockDisponible = inventory?.stock_disponible || 0

    if (!inventory || stockDisponible < units) {
      // Lo que va por peso («Ud:») se compara en kilos, que es como llega su stock
      const unit = line.evo_unit_weight ? ' kg' : ''
      errors.push(`No hay stock suficiente para ${line.product?.name} (${line.product?.code}). Disponible: ${formatQty(Number(stockDisponible))}${unit}, Solicitado: ${formatQty(units)}${unit}. Sugiero aprobar el pedido en pausa.`)
    }
  }
}

// Crea la orden de corte (chapas, con asignación automática de stock) o el
// preparation_item (artículos normales, reservando stock) para `units` unidades
// de la línea. Los errores se añaden a `errors`. Devuelve false si no se llegó a
// crear la orden de corte / preparation_item.
async function createLineFulfillment(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
  line: any,
  units: number,
  userId: string | undefined,
  errors: string[],
  /** Aprobación en pausa: las piezas sin chapa no son un error, se asignan después */
  allowUncovered = false
): Promise<boolean> {
  // Identificar si es chapa usando la tabla de productos de corte (isChapaProduct)
  const { isChapaProduct } = await import('@/lib/product-utils')
  const isChapa = isChapaProduct(
    line.product?.code || '',
    line.product?.category,
    line.product?.name
  )

  console.log(`\n🔍 Procesando línea:`, {
    product_name: line.product?.name,
    product_code: line.product?.code,
    product_category: line.product?.category,
    isChapa,
    units
  })
  
  if (isChapa) {
    // ========== CHAPAS: Crear orden de corte ==========
    console.log(`📋 Línea (CHAPA): ${line.product?.name}, Unidades: ${units}`)
    
    // Tamaño de cada pieza (extraído del código del producto)
    const productSize = extractSizeFromCode(line.product?.code || '') ||
                       line.product?.length_meters ||
                       line.length_meters ||
                       0 // sin largo conocido (line.quantity son unidades, no metros)
    
    // Propuesta del sistema: chapas del largo exacto primero y, si no, las que
    // dejan menos sobrante, sacando de cada chapa todas las piezas que caben.
    // Una orden de corte por tipo de chapa; lo que no se pueda cubrir queda sin
    // chapa para asignarlo a mano (el pedido queda en pausa).
    const { plan, byId } = await planChapaLine(line, units)
    let parentId: string | null = null
    const tramos: Array<{ pieces: number; part: (typeof plan.parts)[number] | null }> = [
      ...plan.parts.map(part => ({ pieces: part.pieces, part })),
      ...(plan.uncovered > 0 ? [{ pieces: plan.uncovered, part: null }] : []),
    ]
    for (const tramo of tramos) {
      const stock = tramo.part ? byId.get(tramo.part.id) : null
      const cutNumber = `CUT-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
      const { data: created, error: cutError }: { data: { id: string } | null; error: { message: string } | null } = await supabase
        .from('cut_orders')
        .insert({
          cut_number: cutNumber,
          order_id: orderId,
          order_line_id: line.id,
          product_id: line.product_id,
          quantity_requested: tramo.pieces,
          quantity_cut: 0,
          status: 'pendiente',
          evo_item_number: line.evo_item_number || null,
          parent_cut_order_id: parentId,
          ...(tramo.part && stock ? {
            material_base_id: stock.product_id,
            material_base_quantity: tramo.part.length,
            pieces_per_sheet: tramo.part.piecesPerSheet,
            material_quantity: tramo.part.sheets,
          } : {}),
        })
        .select('id')
        .maybeSingle()

      if (cutError || !created) {
        console.error('Error creando orden de corte:', cutError?.message)
        errors.push(`No se pudo crear la orden de corte de ${line.product?.name || 'una línea'}`)
        return false
      }
      parentId = parentId || created.id

      if (tramo.part && stock) {
        try {
          await changeReservation(
            supabase, stock.id, tramo.part.sheets,
            `Reserva de ${tramo.part.sheets} chapa${tramo.part.sheets !== 1 ? 's' : ''} de ${stock.code} para ${tramo.pieces} pieza${tramo.pieces !== 1 ? 's' : ''}`,
            { orderId, userId },
          )
          console.log(`✅ ${cutNumber}: ${tramo.pieces} piezas de ${productSize}m con ${tramo.part.sheets} × ${stock.code} (${tramo.part.piecesPerSheet} por chapa)`)
        } catch (stockError: any) {
          console.error(`Error reservando stock para ${cutNumber}:`, stockError.message)
          errors.push(`No se pudo reservar stock para ${line.product?.name || 'una línea'}`)
        }
      } else {
        console.warn(`⚠️ ${cutNumber}: ${tramo.pieces} piezas de ${line.product?.code} sin chapa disponible`)
        if (!allowUncovered) errors.push(`⚠️ No hay stock disponible para ${line.product?.name} (${productSize}m × ${tramo.pieces})`)
      }
    }

  } else {
    // ========== ARTÍCULOS NORMALES: Crear preparation_item ==========
    console.log(`📦 Línea (ARTÍCULO NORMAL): ${line.product?.name}, Unidades: ${units}`)
    console.log(`   → Código: ${line.product?.code}`)
    console.log(`   → Product ID: ${line.product_id}`)
    console.log(`   → Order Line ID: ${line.id}`)
    
    // Fallback: Si el producto no es reconocido como chapa ni accesorio, generar preparation_item por defecto
    if (line.product?.category !== 'accesorios' && !line.product?.category?.includes('accesorio')) {
      console.warn(`⚠️ Producto ${line.product?.code} (${line.product?.name}) no reconocido como chapa ni accesorio, generando preparation_item por defecto`)
    }
    
    try {
      const { createPreparationItem } = await import('./preparation')
      console.log(`   → Llamando a createPreparationItem...`)
      const result = await createPreparationItem(orderId, line.id, line.product_id, units, true, line.evo_item_number || null, line.evo_unit_weight)
      console.log(`✅ Preparation item creado:`, result)
      console.log(`✅ Stock reservado: ${units} unidades`)
    } catch (prepError: any) {
      console.error('❌ Error creando preparation_item:', prepError)
      console.error('   Stack:', prepError.stack)
      { console.error('Error creando preparation_item:', prepError.message); errors.push(`No se pudo crear la preparación de ${line.product?.name || 'un artículo'}`) }
      return false
    }
  }

  return true
}

// Aprobar pedido y generar órdenes de corte CON asignación automática de stock
export async function approveOrder(orderId: string) {
  await requireAdmin()

  const supabase = createAdminClient()

  // Obtener usuario actual (admin)
  const { data: { user } } = await supabase.auth.getUser()

  // Obtener el pedido con sus líneas
  const { data: orderData, error: orderError } = await supabase
    .from('orders')
    .select('*, order_lines(*, product:products(*))')
    .eq('id', orderId)
    .limit(1)

  if (orderError) throw orderError
  if (!orderData || orderData.length === 0) {
    throw new UserError('Pedido no encontrado')
  }
  const order = orderData[0]

  // Verificar que el pedido esté en estado 'nuevo'
  if (order.status !== 'nuevo') {
    throw new UserError('Solo se pueden aprobar pedidos en estado "nuevo"')
  }

  const errors: string[] = []

  // PRIMERO: Verificar stock disponible para todos los productos antes de crear items
  for (const line of order.order_lines || []) {
    // line.quantity es el total en metros para chapas (units * length_meters), no la
    // cantidad de piezas: hay que usar line.units igual que al crear la orden de corte.
    const units = lineUnits(line)
    await checkLineStock(supabase, line, units, errors)
  }

  // Sin stock no se aprueba nada. Se devuelve (no se lanza): en producción Next
  // oculta el mensaje de los errores lanzados y el admin vería un error técnico.
  if (errors.length > 0) {
    console.log('❌ Errores de stock detectados:', errors)
    return { success: false, notApproved: true, errors }
  }

  // NUEVO: Crear órdenes de corte para CHAPAS y preparation_items para ARTÍCULOS NORMALES
  for (const line of order.order_lines) {
    // Cantidad de unidades que pide el cliente
    const units = lineUnits(line) || 1

    await createLineFulfillment(supabase, orderId, line, units, user?.id, errors)

    // Pequeño delay para evitar duplicados en el timestamp
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // Validación post-aprobación: verificar que todos los items generaron algo
  const { data: validation } = await supabase
    .from('orders')
    .select(`
      order_lines(id),
      cut_orders(id, order_line_id),
      preparation_items(id, order_line_id)
    `)
    .eq('id', orderId)
    .maybeSingle()

  if (validation) {
    const totalLines = validation.order_lines?.length || 0
    // Una línea puede tener varias órdenes de corte (una por tipo de chapa):
    // se cuentan las líneas que han generado algo, no las órdenes
    const totalGenerated = new Set([...(validation.cut_orders || []), ...(validation.preparation_items || [])].map((x: any) => x.order_line_id || x.id)).size
    
    if (totalLines !== totalGenerated) {
      const warning = `⚠️ DISCREPANCIA: ${totalLines} items vs ${totalGenerated} generados (${validation.cut_orders?.length || 0} cortes + ${validation.preparation_items?.length || 0} preparaciones)`
      console.warn(warning)
      errors.push(warning)
      
      // Agregar warning a las notas del pedido
      await supabase
        .from('orders')
        .update({
          notes: `DISCREPANCIA DETECTADA: ${totalLines} items en pedido vs ${totalGenerated} generados. Revisar manualmente.`
        })
        .eq('id', orderId)
    } else {
      console.log(`✅ Validación OK: ${totalLines} items = ${totalGenerated} generados`)
    }
  }

  // Si hay errores de stock, no aprobar el pedido y retornar error
  if (errors.length > 0) {
    return { 
      success: false,
      errors: errors
    }
  }

  // Actualizar estado del pedido a "aprobado"
  await supabase
    .from('orders')
    .update({ 
      status: 'aprobado',
      approved_at: new Date().toISOString(),
      approved_by: user?.id || null
    })
    .eq('id', orderId)

  // Revalidar rutas de pedidos y stock
  revalidateOrders(orderId)
  revalidateStock()
  
  return { 
    success: true
  }
}

// Aprobar la ampliación de un pedido modificado desde EVO (estado 'modificado'):
// crea cortes / preparaciones solo para order_lines.quantity_pending_approval y
// devuelve el pedido al estado que tenía. Lo que ya estaba aprobado no se toca.
// Con onHold solo se asigna lo que tiene stock (como approveOrderOnHold) y el
// pedido queda en 'aprobado_en_pausa' hasta asignar el resto a mano.
export async function approveOrderModification(orderId: string, options?: { onHold?: boolean }) {
  await requireAdmin()

  const onHold = options?.onHold ?? false
  const supabase = createAdminClient()

  const { data: { user } } = await supabase.auth.getUser()

  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, status, status_before_modification, order_lines(*, product:products(*))')
    .eq('id', orderId)
    .single()

  if (orderError) throw orderError
  if (order.status !== 'modificado') {
    throw new UserError(`No se puede aprobar la ampliación de un pedido en estado "${order.status}"`)
  }

  const pendingLines = (order.order_lines || []).filter((l: any) => (l.quantity_pending_approval || 0) > 0)
  if (pendingLines.length === 0) {
    throw new UserError('Este pedido no tiene ampliaciones pendientes de aprobar')
  }

  const errors: string[] = []

  // PRIMERO: Verificar stock disponible solo para lo pendiente (en pausa no hace falta)
  if (!onHold) {
    for (const line of pendingLines) {
      await checkLineStock(supabase, line, line.quantity_pending_approval, errors)
    }

    if (errors.length > 0) {
      console.log('❌ Errores de stock detectados en la ampliación:', errors)
      return { success: false, notApproved: true, errors }
    }
  }

  for (const line of pendingLines) {
    const pending = line.quantity_pending_approval
    const created = onHold
      ? await createLineFulfillmentWhereStock(supabase, orderId, line, pending, user?.id, errors)
      : await createLineFulfillment(supabase, orderId, line, pending, user?.id, errors)
    if (!created) continue

    // Lo pendiente pasa a aprobado
    const { error: lineError } = await supabase
      .from('order_lines')
      .update({ ...lineUnitsUpdate(line, lineUnits(line) + pending), quantity_pending_approval: 0 })
      .eq('id', line.id)
    if (lineError) { console.error('Error actualizando línea:', lineError.message); errors.push(`No se pudo actualizar la línea de ${line.product?.name}`) }

    // Pequeño delay para evitar duplicados en el timestamp
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // Volver al estado real del pedido (la planta ha podido seguir trabajando
  // mientras tanto; updateOrderStatus lo mantiene en status_before_modification).
  const restoredStatus = onHold ? 'aprobado_en_pausa' : (order.status_before_modification || 'aprobado')
  await supabase
    .from('orders')
    .update({ status: restoredStatus, status_before_modification: null })
    .eq('id', orderId)

  // En pausa, si todo lo añadido tenía stock, no hay nada que asignar a mano
  if (onHold) {
    const { checkAndActivateOrderOnHold } = await import('./stock-management')
    await checkAndActivateOrderOnHold(orderId)
  }

  // Solo recalcular si la planta ya había empezado: un pedido 'finalizado' con
  // cortes nuevos vuelve a 'en_corte'. 'aprobado' y 'aprobado_en_pausa' se quedan igual.
  if (restoredStatus === 'en_corte' || restoredStatus === 'finalizado') {
    await updateOrderStatus(orderId)
  }

  revalidateOrders(orderId)
  revalidateStock()

  if (errors.length > 0) {
    return { success: false, errors }
  }
  return { success: true }
}

// Mantener función legacy para compatibilidad (ahora llama a approveOrder)
export async function generateCutOrders(orderId: string) {
  await requireAdmin()

  console.log('🔵 generateCutOrders llamado con orderId:', orderId)
  const result = await approveOrder(orderId)
  console.log('🔵 generateCutOrders retornando:', result)
  return result
}

/**
 * Botón «Aprobar» de la lista y del detalle: aprueba el pedido y, si alguna
 * línea no tiene stock, lo aprueba en pausa (se asigna lo que tiene stock y el
 * resto queda para asignar a mano). approveOrder comprueba el stock antes de
 * crear nada, así que no hay nada que deshacer al pasar a la pausa.
 */
export async function approveOrderOrHold(orderId: string): Promise<{
  success: boolean
  mode: 'aprobado' | 'en_pausa'
  errors?: string[]
}> {
  await requireAdmin()
  const res = await approveOrder(orderId)
  if (res.success || !res.notApproved) return { success: res.success, mode: 'aprobado', errors: res.errors }

  await approveOrderOnHold(orderId)
  const { data } = await createAdminClient().from('orders').select('status').eq('id', orderId).single()
  return { success: true, mode: data?.status === 'aprobado_en_pausa' ? 'en_pausa' : 'aprobado', errors: res.errors }
}

// Actualizar estado del pedido basado en el estado de sus órdenes de corte Y preparation_items
export async function updateOrderStatus(orderId: string) {
  await requireStaff()

  const supabase = createAdminClient()

  // Cortes, preparaciones y estado actual del pedido, en paralelo
  const [cutRes, prepRes, currentRes] = await Promise.all([
    supabase
      .from('cut_orders')
      .select('status, quantity_requested, quantity_cut, material_base_id')
      .eq('order_id', orderId),
    supabase
      .from('preparation_items')
      .select('status, quantity_requested, quantity_prepared, assigned_inventory_id')
      .eq('order_id', orderId),
    supabase
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single(),
  ])
  const { data: cutOrders, error: cutError } = cutRes
  if (cutError) throw cutError
  const { data: prepItems, error: prepError } = prepRes
  if (prepError) throw prepError
  const current = currentRes.data

  // Si no hay ni órdenes de corte ni preparation_items, el pedido debe estar en 'nuevo'
  if ((!cutOrders || cutOrders.length === 0) && (!prepItems || prepItems.length === 0)) {
    return
  }

  // Contar items completados
  const completedCutOrders = (cutOrders || []).filter(co => 
    (co.quantity_cut || 0) >= co.quantity_requested
  ).length
  
  const completedPrepItems = (prepItems || []).filter(pi => 
    (pi.quantity_prepared || 0) >= pi.quantity_requested
  ).length

  const totalItems = (cutOrders?.length || 0) + (prepItems?.length || 0)
  const completedItems = completedCutOrders + completedPrepItems
  
  // Verificar si hay items en proceso
  const inProgressCutOrders = (cutOrders || []).filter(co => co.status === 'pendiente').length
  const inProgressPrepItems = (prepItems || []).filter(pi => pi.status === 'en_proceso').length
  
  // Verificar si hay trabajos parciales
  const partialCuts = (cutOrders || []).filter(co => 
    (co.quantity_cut || 0) > 0 && (co.quantity_cut || 0) < co.quantity_requested
  ).length
  
  const partialPreps = (prepItems || []).filter(pi => 
    (pi.quantity_prepared || 0) > 0 && (pi.quantity_prepared || 0) < pi.quantity_requested
  ).length

  let newStatus = 'aprobado'

  if (completedItems === totalItems) {
    // Todos los items completados
    newStatus = 'finalizado'
  } else if (completedItems > 0 || inProgressCutOrders > 0 || inProgressPrepItems > 0 || partialCuts > 0 || partialPreps > 0) {
    // Si hay algún item completado, en proceso, o parcial → está en corte
    newStatus = 'en_corte'
  }

  console.log(`📊 Estado del pedido ${orderId}: ${completedItems}/${totalItems} completados (${completedCutOrders} cortes + ${completedPrepItems} preparados) → ${newStatus}`)

  // Un pedido 'modificado' (ampliación de EVO sin aprobar) conserva ese estado
  // mientras la planta trabaja lo ya aprobado: el estado real se guarda en
  // status_before_modification y se restaura al aprobar la ampliación.
  // Un pedido con una entrega parcial conserva ese estado aunque la planta
  // termine lo que faltaba: solo el remito final (webhook) lo pasa a entregado.
  if (current?.status === 'parcialmente_entregado') return

  // Un pedido en pausa sigue en pausa mientras le quede alguna línea pendiente
  // sin stock asignado: solo checkAndActivateOrderOnHold lo saca de ahí. Sin
  // esto, cambiar una chapa o cortar lo ya reservado lo pasaba a 'en_corte'.
  if (current?.status === 'aprobado_en_pausa') {
    const missingStock =
      (cutOrders || []).some((co: any) => !co.material_base_id && co.status === 'pendiente' && (co.quantity_cut || 0) < co.quantity_requested) ||
      (prepItems || []).some((pi: any) => !pi.assigned_inventory_id && (pi.quantity_prepared || 0) < pi.quantity_requested)
    if (missingStock) return
  }

  await supabase
    .from('orders')
    .update(current?.status === 'modificado'
      ? { status_before_modification: newStatus }
      : { status: newStatus })
    .eq('id', orderId)

  // Revalidar de forma agresiva para actualizar la tablet inmediatamente
  revalidatePath('/planta', 'layout')
  revalidatePath('/admin', 'layout')
  revalidatePath(`/planta/pedidos/${orderId}`)
  revalidatePath(`/admin/pedidos/${orderId}`)
  
  // Revalidar estado del pedido
  revalidateOrderStatus(orderId)
}

/**
 * Marcar pedido como entregado
 * Consume el stock reservado de todas las órdenes completadas
 */
export async function markOrderAsDelivered(orderId: string) {
  await requireAdmin()

  const supabase = createAdminClient()

  // Obtener usuario actual
  const { data: { user } } = await supabase.auth.getUser()

  // Verificar que todas las órdenes de corte estén completadas
  const { data: cutOrders, error: cutOrdersError } = await supabase
    .from('cut_orders')
    .select('id, status, material_base_id, quantity_requested, quantity_cut')
    .eq('order_id', orderId)

  if (cutOrdersError) throw cutOrdersError

  // Verificar que todos los preparation_items estén completados
  const { data: prepItems, error: prepItemsError } = await supabase
    .from('preparation_items')
    .select('id, status, assigned_inventory_id, quantity_requested, quantity_prepared')
    .eq('order_id', orderId)

  if (prepItemsError) throw prepItemsError

  // Verificar que todas las órdenes de corte tengan quantity_cut >= quantity_requested
  const allCutOrdersCompleted = cutOrders?.every(co => (co.quantity_cut || 0) >= co.quantity_requested) ?? true
  
  // Verificar que todos los preparation_items tengan quantity_prepared >= quantity_requested
  const allPrepItemsCompleted = prepItems?.every(pi => (pi.quantity_prepared || 0) >= pi.quantity_requested) ?? true
  
  if (!allCutOrdersCompleted || !allPrepItemsCompleted) {
    throw new UserError('No se puede marcar como entregado: hay items pendientes de completar')
  }

  // Obtener estado anterior del pedido
  const { data: orderData, error: orderError } = await supabase
    .from('orders')
    .select('status, order_number')
    .eq('id', orderId)
    .single()

  if (orderError) throw orderError

  // Guard: solo se puede entregar un pedido en_corte o finalizado
  if (orderData.status !== 'en_corte' && orderData.status !== 'finalizado') {
    throw new UserError(
      `No se puede marcar como entregado: el pedido debe estar en "en_corte" o "finalizado" (actual: "${orderData.status}")`
    )
  }

  // Preparar información del stock para historial (sin consumir localmente)
  const stockConsumed = []
  const previousStatus = orderData.status

  // Guardar información del stock para historial (EVO actualizará vía webhook)
  for (const cutOrder of cutOrders || []) {
    if (cutOrder.material_base_id) {
      // Obtener el inventory_id del producto asignado
      const { data: inventoryData, error: invError } = await supabase
        .from('inventory')
        .select('id')
        .eq('product_id', cutOrder.material_base_id)
        .limit(1)

      if (invError || !inventoryData || inventoryData.length === 0) {
        console.error('Error finding inventory:', invError)
        continue
      }

      const inventory = inventoryData[0]

      console.log(`📦 Registrando ${cutOrder.quantity_requested} unidades de stock para orden de corte ${cutOrder.id} (EVO actualizará)`)

      // Guardar información del stock para historial
      stockConsumed.push({
        cut_order_id: cutOrder.id,
        inventory_id: inventory.id,
        quantity: cutOrder.quantity_requested
      })
    }
  }

  // Guardar información del stock de preparation_items para historial
  for (const prepItem of prepItems || []) {
    if (prepItem.assigned_inventory_id) {
      console.log(`📦 Registrando ${prepItem.quantity_requested} unidades de stock para preparation_item ${prepItem.id} (EVO actualizará)`)

      // Guardar información del stock para historial
      stockConsumed.push({
        preparation_item_id: prepItem.id,
        inventory_id: prepItem.assigned_inventory_id,
        quantity: prepItem.quantity_requested
      })
    }
  }

  // Marcar todos los cut_orders como 'entregado'
  for (const cutOrder of cutOrders || []) {
    const { error: updateError } = await supabase
      .from('cut_orders')
      .update({ status: 'entregado' })
      .eq('id', cutOrder.id)
    
    if (updateError) {
      console.error(`Error actualizando estado de cut_order ${cutOrder.id}:`, updateError)
    } else {
      console.log(`✅ Cut order ${cutOrder.id} marcado como entregado`)
    }
  }

  // Marcar todos los preparation_items como 'entregado'
  for (const prepItem of prepItems || []) {
    const { error: updateError } = await supabase
      .from('preparation_items')
      .update({ status: 'entregado' })
      .eq('id', prepItem.id)
    
    if (updateError) {
      console.error(`Error actualizando estado de preparation_item ${prepItem.id}:`, updateError)
    } else {
      console.log(`✅ Preparation item ${prepItem.id} marcado como entregado`)
    }
  }

  // Actualizar estado del pedido
  const { error: updateError } = await supabase
    .from('orders')
    .update({ status: 'entregado' })
    .eq('id', orderId)

  if (updateError) throw updateError

  // NUEVO: Guardar en historial de entregas para poder deshacer
  console.log('📝 Guardando en delivery_history...', {
    order_id: orderId,
    delivered_by: user?.id,
    previous_status: previousStatus,
    stock_consumed_count: stockConsumed.length,
    stock_consumed: stockConsumed
  })

  const { data: historyData, error: historyError } = await supabase
    .from('delivery_history')
    .insert({
      order_id: orderId,
      delivered_by: user?.id,
      previous_status: previousStatus,
      stock_consumed: stockConsumed
    })
    .select()

  if (historyError) {
    console.error('❌ Error guardando historial de entrega:', historyError)
    console.error('❌ Detalles:', {
      code: historyError.code,
      message: historyError.message,
      details: historyError.details,
      hint: historyError.hint
    })
    // No lanzar error, la entrega ya se completó
  } else if (historyData && historyData.length > 0) {
    console.log('✅ delivery_history guardado correctamente:', historyData[0].id)
  } else {
    console.error('❌ No se devolvieron datos después de insertar en delivery_history')
  }

  // Registrar en el log
  if (orderData) {
    await supabase.from('order_activity_log').insert({
      order_id: orderId,
      activity_type: 'delivered',
      description: `Pedido ${orderData.order_number} marcado como entregado`,
      metadata: {
        cut_orders_count: cutOrders?.length || 0,
        previous_status: previousStatus,
        stock_consumed_count: stockConsumed.length
      }
    })
  }

  // Notificar a RAM que el pedido fue entregado
  try {
    const { data: orderFull } = await supabase
      .from('orders')
      .select(`
        id,
        order_number,
        evo_order_id,
        ref_evo,
        lines:order_lines(
          quantity,
          product:products(id, code, unit, evo_product_id)
        )
      `)
      .eq('id', orderId)
      .single()

    if (orderFull) {
      const items = (orderFull.lines || []).map((line: any) => {
        const product = Array.isArray(line.product) ? line.product[0] : line.product
        return {
          product_id: product?.id,
          product_code: product?.code,
          evo_product_id: product?.evo_product_id,
          quantity: line.quantity,
          unit: 'ud', // RAM cuenta siempre en unidades
        }
      })

      await notifyPedidoCompletado({
        orderId,
        orderNumber: orderFull.order_number,
        evoOrderId: orderFull.evo_order_id || orderFull.ref_evo?.id_pedido,
        items,
      })
    }
  } catch (notifyError) {
    console.error('Error notificando pedido completado a RAM:', notifyError)
  }

  // Revalidar pedidos y stock
  revalidateOrders(orderId)
  revalidateStock()

  return { success: true }
}

/**
 * Deshacer entrega de un pedido (solo dentro de 24 horas)
 * Restaura el stock consumido y revierte el estado del pedido
 */
export async function undoOrderDelivery(orderId: string) {
  await requireAdmin()

  const supabase = createAdminClient()

  // Obtener usuario actual
  const { data: { user } } = await supabase.auth.getUser()

  // Buscar historial activo de esta entrega (el más reciente)
  const { data: deliveryHistory, error: historyError } = await supabase
    .from('delivery_history')
    .select('*')
    .eq('order_id', orderId)
    .eq('is_active', true)
    .order('delivered_at', { ascending: false })
    .limit(1)
    .single()

  if (historyError) {
    if (historyError.code === 'PGRST116') {
      throw new UserError('No se encontró historial de entrega para este pedido')
    }
    throw historyError
  }

  // Guard: solo se puede deshacer una entrega dentro de las 24h siguientes
  const deliveredAt = new Date(deliveryHistory.delivered_at).getTime()
  const hoursSinceDelivery = (Date.now() - deliveredAt) / (1000 * 60 * 60)
  if (hoursSinceDelivery > 24) {
    throw new UserError(
      `No se puede deshacer: han pasado más de 24 horas desde la entrega (${Math.floor(hoursSinceDelivery)}h)`
    )
  }

  console.log(`🔄 Deshaciendo entrega del pedido ${orderId}`)

  // 1. Revertir estado de items de 'entregado' a 'completada'
  // NOTA: NO restauramos stock local - EVO actualizará vía webhook
  const { data: cutOrders } = await supabase
    .from('cut_orders')
    .select('id')
    .eq('order_id', orderId)
    .eq('status', 'entregado')
  
  if (cutOrders) {
    for (const cutOrder of cutOrders) {
      const { error: updateError } = await supabase
        .from('cut_orders')
        .update({ status: 'completada' })
        .eq('id', cutOrder.id)
      
      if (updateError) {
        console.error(`Error revirtiendo estado de cut_order ${cutOrder.id}:`, updateError)
      } else {
        console.log(`✅ Cut order ${cutOrder.id} revertido a completada`)
      }
    }
  }

  const { data: prepItems } = await supabase
    .from('preparation_items')
    .select('id')
    .eq('order_id', orderId)
    .eq('status', 'entregado')
  
  if (prepItems) {
    for (const prepItem of prepItems) {
      const { error: updateError } = await supabase
        .from('preparation_items')
        .update({ status: 'completada' })
        .eq('id', prepItem.id)
      
      if (updateError) {
        console.error(`Error revirtiendo estado de preparation_item ${prepItem.id}:`, updateError)
      } else {
        console.log(`✅ Preparation item ${prepItem.id} revertido a completada`)
      }
    }
  }

  // 1b. Volver a reservar lo que la entrega había liberado, en el inventario
  // real de cada corte / preparación, y dejar los contadores de entregado a 0
  // para que una nueva entrega vuelva a liberar exactamente lo mismo.
  // (stock_total no se toca: lo sincroniza EVO.)
  const { data: deliveredCuts } = await supabase
    .from('cut_orders')
    .select('id, quantity_delivered, assigned_inventory_id, material_base_id')
    .eq('order_id', orderId)
    .gt('quantity_delivered', 0)
  const { data: deliveredPreps } = await supabase
    .from('preparation_items')
    .select('id, quantity_delivered, assigned_inventory_id')
    .eq('order_id', orderId)
    .gt('quantity_delivered', 0)
  const toRestore: Array<{ table: 'cut_orders' | 'preparation_items'; id: string; inventoryId: string | null; fallbackProductId: string | null; amount: number }> = [
    ...(deliveredCuts || []).map(c => ({ table: 'cut_orders' as const, id: c.id, inventoryId: c.assigned_inventory_id, fallbackProductId: c.material_base_id, amount: c.quantity_delivered })),
    ...(deliveredPreps || []).map(p => ({ table: 'preparation_items' as const, id: p.id, inventoryId: p.assigned_inventory_id, fallbackProductId: null, amount: p.quantity_delivered })),
  ]
  for (const item of toRestore) {
    const invQuery = supabase.from('inventory').select('id, product_id, stock_reservado')
    const { data: inventory } = item.inventoryId
      ? await invQuery.eq('id', item.inventoryId).maybeSingle()
      : item.fallbackProductId
        ? await invQuery.eq('product_id', item.fallbackProductId).maybeSingle()
        : { data: null }
    if (inventory) {
      const before = inventory.stock_reservado || 0
      await supabase.from('inventory').update({ stock_reservado: before + item.amount }).eq('id', inventory.id)
      await supabase.from('stock_movements').insert({
        product_id: inventory.product_id,
        movement_type: 'reserva',
        quantity: item.amount,
        stock_before: before,
        stock_after: before + item.amount,
        reference_id: orderId,
        reference_type: 'order',
        notes: 'Reserva restaurada al deshacer la entrega',
      })
    }
    await supabase.from(item.table).update({ quantity_delivered: 0 }).eq('id', item.id)
  }

  // 2. Revertir el estado del pedido
  const { error: updateError } = await supabase
    .from('orders')
    .update({ status: deliveryHistory.previous_status, delivered_at: null })
    .eq('id', orderId)

  if (updateError) throw updateError

  // 3. Marcar el historial como inactivo
  const { error: deactivateError } = await supabase
    .from('delivery_history')
    .update({ 
      is_active: false,
      updated_at: new Date().toISOString()
    })
    .eq('id', deliveryHistory.id)

  if (deactivateError) {
    console.error('Error desactivando historial:', deactivateError)
  }

  // 4. Registrar en el log
  const { data: orderData } = await supabase
    .from('orders')
    .select('order_number')
    .eq('id', orderId)
    .limit(1)

  if (orderData && orderData.length > 0) {
    const order = orderData[0]
    await supabase.from('order_activity_log').insert({
      order_id: orderId,
      activity_type: 'delivery_undone',
      description: `Entrega del pedido ${order.order_number} deshecha`,
      metadata: {
        delivered_at: deliveryHistory.delivered_at,
        undone_by: user?.id,
        restored_status: deliveryHistory.previous_status,
        stock_restored_count: deliveryHistory.stock_consumed.length
      }
    })
  }

  // Revalidar pedidos y stock
  revalidateOrders(orderId)
  revalidateStock()

  console.log(`✅ Entrega del pedido ${orderId} deshecha correctamente`)
  return { success: true }
}
