'use server'

import { requireAdmin, requireStaff } from '@/lib/auth/guards'
import { createAdminClient } from '@/lib/supabase/server'
import { revalidateOrders, revalidateStock } from '@/lib/revalidate'
import { notifyChapaPreparada } from '@/lib/ram-outbound'
import { offlineNote } from '@/lib/planta-offline-time'
import { UserError } from '@/lib/user-error'
import { formatQty, physicalUnits, round3 } from '@/lib/quantity'

/**
 * Crear preparation_item para un artículo que no requiere corte
 * @param reserveStock - Si es false, crea el item sin reservar stock (para aprobación en pausa)
 */
export async function createPreparationItem(
  orderId: string,
  orderLineId: string,
  productId: string,
  quantityRequested: number,
  reserveStock: boolean = true,
  evoItemNumber?: string | null,
  /** Kilos de cada unidad física si la línea va por peso («Ud:»); la cantidad ya viene en kilos */
  unitWeight?: number | null
) {
  await requireAdmin()

  // Usar admin client para bypass RLS
  const { createAdminClient } = await import('@/lib/supabase/server')
  const supabase = createAdminClient()

  let selectedInventory: any = null

  if (reserveStock) {
    // 1. Buscar stock exacto del producto (match por product_id)
    const { data: inventory, error: inventoryError } = await supabase
      .from('inventory')
      .select('id, product_id, stock_disponible')
      .eq('product_id', productId)
      .gt('stock_disponible', 0)
      .limit(1)
    
    if (inventoryError || !inventory || inventory.length === 0) {
      const { data: product } = await supabase
        .from('products')
        .select('name, code')
        .eq('id', productId)
        .single()
      
      throw new UserError(`No hay stock disponible de ${product?.name || productId}. Sugiero aprobar el pedido en pausa.`)
    }

    selectedInventory = inventory[0]
    const unit = unitWeight ? ' kg' : ''

    // 2. Verificar que hay suficiente stock
    if (selectedInventory.stock_disponible < quantityRequested) {
      const { data: product } = await supabase
        .from('products')
        .select('name')
        .eq('id', productId)
        .single()
      
      throw new UserError(
        `Stock insuficiente de ${product?.name}. Disponible: ${formatQty(selectedInventory.stock_disponible)}${unit}, Solicitado: ${formatQty(quantityRequested)}${unit}. Sugiero aprobar el pedido en pausa.`
      )
    }
  }

  // 3. Crear preparation_item
  const { data: prepItem, error: prepError } = await supabase
    .from('preparation_items')
    .insert({
      order_id: orderId,
      order_line_id: orderLineId,
      product_id: productId,
      quantity_requested: quantityRequested,
      assigned_inventory_id: selectedInventory?.id || null,
      status: 'pendiente',
      evo_item_number: evoItemNumber || null,
      evo_unit_weight: unitWeight || null
    })
    .select()
    .single()

  if (prepError) {
    console.error('❌ Error creando preparation_item:', prepError)
    throw prepError
  }

  // 4. Reservar stock solo si reserveStock es true
  if (reserveStock && selectedInventory) {
    const { reserveStockBatch } = await import('@/app/actions/stock-management')
    await reserveStockBatch(selectedInventory.id, quantityRequested)
  }

  return prepItem
}

/**
 * Marcar artículo como preparado (total o parcialmente)
 */
export async function prepareItem(
  itemId: string,
  quantityPrepared: number,
  clientOperatorId?: string,
  /** Hora real si se hizo sin conexión y llega más tarde */
  occurredAt?: string
) {
  const actor = await requireStaff()
  // El operario es el de la sesión de planta; el del cliente solo cuenta si actúa un admin
  const operatorId = actor.kind === 'operator' ? actor.operatorId : clientOperatorId

  // Usar admin client para bypass RLS
  const { createAdminClient } = await import('@/lib/supabase/server')
  const supabase = createAdminClient()

  console.log(`\n📦 Preparando artículo ${itemId}: ${quantityPrepared} unidades`)

  // 1. Obtener preparation_item con información del pedido
  const { data: item, error: itemError } = await supabase
    .from('preparation_items')
    .select(`
      *,
      product:products(*),
      order:orders!preparation_items_order_id_fkey(id, order_number, evo_order_id, ref_evo)
    `)
    .eq('id', itemId)
    .single()

  if (itemError || !item) {
    throw new UserError('Ese artículo ya no existe en el pedido')
  }

  // 2. Obtener operario desde localStorage (ya no necesitamos auth)
  // El operario se pasa desde el cliente, no lo obtenemos aquí

  // 3. Validar cantidad
  // Cantidades con decimales para lo que se vende por kilo (0,3): sin errores de coma flotante
  const newTotal = round3(Number(item.quantity_prepared) + quantityPrepared)
  if (newTotal > Number(item.quantity_requested)) {
    throw new UserError(
      `Cantidad excede lo solicitado. Preparadas: ${item.quantity_prepared}, Intentando añadir: ${quantityPrepared}, Total solicitado: ${item.quantity_requested}`
    )
  }

  // 4. Preparar datos para EVO ANTES de actualizar la BD
  console.log(`📤 Preparando evento PREP para EVO (artículo preparado)`)
  
  const orderData = Array.isArray(item.order) ? item.order[0] : item.order
  
  // Obtener nro_item desde ref_evo o evo_item_number del preparation_item
  const refEvo = orderData.ref_evo || {}
  const nroItem = item.evo_item_number || refEvo.nro_item || refEvo.item_number || 1
  
  // Construir movimiento PREP con la cantidad preparada en esta operación
  const movimientos = [{
    tipo: 'PREP' as const,
    nro_item: nroItem,
    id_articulo: item.product.code,
    // A EVO siempre en las unidades del pedido: lo que va por peso se guarda en
    // kilos y aquí vuelve a unidades físicas (EVO hace su propia conversión)
    cantidad: physicalUnits(quantityPrepared, item.evo_unit_weight),
  }]
  
  // Obtener código del operario si se proporcionó
  // (La tabla plant_operators que se consultaba aquí no existe: a EVO siempre
  // se le ha enviado el id del operario, y se mantiene así.)
  const operario = operatorId || 'operario'
  const { data: operatorRow } = operatorId
    ? await supabase.from('users').select('full_name').eq('id', operatorId).maybeSingle()
    : { data: null }
  const operatorName = operatorRow?.full_name || 'Operario'
  
  // 5. Encolar evento a EVO PRIMERO (antes de actualizar BD)
  // Si esto falla, no se actualiza el preparation_item
  try {
    await notifyChapaPreparada({
      cutOrderId: itemId, // Usamos el preparation_item_id como referencia
      orderId: orderData.id,
      idPedido: orderData.evo_order_id || orderData.order_number,
      refEvo: refEvo,
      operario,
      movimientos,
    })
    console.log(`✅ Evento PREP encolado para EVO`)
  } catch (error) {
    console.error('❌ Error encolando evento PREP a EVO:', error)
    throw new UserError('No se pudo avisar a EVO, así que no se ha registrado. Vuelve a intentarlo.')
  }

  // 6. Actualizar preparation_item (si llegamos aquí, el evento se encoló correctamente)
  const isCompleted = newTotal >= Number(item.quantity_requested)
  const { error: updateError } = await supabase
    .from('preparation_items')
    .update({
      quantity_prepared: newTotal,
      status: isCompleted ? 'completada' : 'en_proceso',
      started_at: item.started_at || new Date().toISOString(),
      finished_at: isCompleted ? new Date().toISOString() : null,
      updated_at: new Date().toISOString()
    })
    .eq('id', itemId)

  if (updateError) {
    console.error('Error actualizando preparation_item:', updateError)
    throw updateError
  }

  console.log(`✅ Artículo actualizado: ${newTotal}/${item.quantity_requested} preparadas`)

  // 6. Registrar actividad
  await supabase.from('order_activity_log').insert({
    order_id: item.order_id,
    activity_type: 'item_prepared',
    description: `${operatorName} preparó ${item.evo_unit_weight
      ? `${formatQty(quantityPrepared)} kg (${formatQty(physicalUnits(quantityPrepared, item.evo_unit_weight))} unidades)`
      : `${formatQty(quantityPrepared)} unidades`} de ${item.product.name}${offlineNote(occurredAt)}`,
    metadata: {
      preparation_item_id: itemId,
      quantity: quantityPrepared,
      is_completed: isCompleted,
      occurred_at: occurredAt ?? null,
    }
  })

  // 7. Actualizar estado del pedido
  const { updateOrderStatus } = await import('@/app/actions/orders')
  await updateOrderStatus(item.order_id)

  // 8. Revalidar
  revalidateOrders(item.order_id)

  return { success: true, isCompleted, newTotal }
}

/**
 * Asignar stock a un preparation_item (para aprobación en pausa)
 */
export async function assignStockToPreparationItem(
  itemId: string,
  inventoryId: string,
  quantityToReserve: number
) {
  await requireAdmin()

  const supabase = createAdminClient()

  console.log(`\n📦 === ASIGNANDO STOCK A PREPARATION_ITEM ===`)
  console.log(`   Item ID: ${itemId}`)
  console.log(`   Inventory ID: ${inventoryId}`)
  console.log(`   Quantity to Reserve: ${quantityToReserve}`)

  // 1. Verificar que el item existe
  const { data: item, error: itemError } = await supabase
    .from('preparation_items')
    .select('*, product:products(*)')
    .eq('id', itemId)
    .single()

  if (itemError || !item) {
    throw new UserError('Ese artículo ya no existe en el pedido')
  }

  // 2. Verificar stock disponible
  const { data: inventory, error: invError } = await supabase
    .from('inventory')
    .select('*, product:products(*)')
    .eq('id', inventoryId)
    .single()

  if (invError || !inventory) {
    throw new UserError('No se encontró ese stock')
  }

  if (inventory.stock_disponible < quantityToReserve) {
    throw new UserError(
      `Stock insuficiente. Disponible: ${inventory.stock_disponible}, Solicitado: ${quantityToReserve}`
    )
  }

  // 3. Asignar inventario al item
  const { error: updateError } = await supabase
    .from('preparation_items')
    .update({
      assigned_inventory_id: inventoryId
    })
    .eq('id', itemId)

  if (updateError) {
    throw new Error(`Error asignando inventario: ${updateError.message}`)
  }

  // 4. Reservar stock (optimizado - una sola query)
  const { data: currentStock } = await supabase
    .from('inventory')
    .select('stock_reservado')
    .eq('id', inventoryId)
    .single()

  const newReservado = (currentStock?.stock_reservado || 0) + quantityToReserve

  const { error: reserveError } = await supabase
    .from('inventory')
    .update({ stock_reservado: newReservado })
    .eq('id', inventoryId)

  if (reserveError) {
    throw new Error(`Error reservando stock: ${reserveError.message}`)
  }

  // Registrar movimiento único
  const { data: { user } } = await supabase.auth.getUser()
  await supabase.from('stock_movements').insert({
    product_id: inventory.product_id,
    movement_type: 'reserva',
    quantity: quantityToReserve,
    stock_before: currentStock?.stock_reservado || 0,
    stock_after: newReservado,
    user_id: user?.id,
    notes: `Reserva de ${quantityToReserve} unidades de ${inventory.product?.name || 'producto'}`,
  })

  console.log(`✅ Stock asignado y reservado: ${quantityToReserve} unidades (optimizado)`)

  // 5. Registrar actividad
  await supabase.from('order_activity_log').insert({
    order_id: item.order_id,
    activity_type: 'stock_assigned',
    description: `Stock asignado manualmente: ${inventory.product?.code} para ${item.product?.name}`,
    metadata: {
      preparation_item_id: itemId,
      inventory_id: inventoryId,
      quantity: quantityToReserve
    }
  })

  // Si el pedido estaba en pausa y ya tiene todo el stock, se activa
  const { checkAndActivateOrderOnHold } = await import('@/app/actions/stock-management')
  await checkAndActivateOrderOnHold(item.order_id)

  revalidateOrders(item.order_id)
  revalidateStock()

  return { success: true }
}

/**
 * Obtener preparation_items de un pedido
 */
export async function getPreparationItemsByOrder(orderId: string) {
  await requireAdmin()

  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('preparation_items')
    .select(`
      *,
      product:products(*),
      assigned_inventory:inventory(*, product:products(*)),
      assigned_operator:users(*)
    `)
    .eq('order_id', orderId)
    .order('created_at', { ascending: true })

  if (error) throw error
  return data || []
}
