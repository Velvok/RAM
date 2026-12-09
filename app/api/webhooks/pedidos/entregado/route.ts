import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { headers } from 'next/headers'
import { createWebhookVerifier } from '@/lib/webhook-security'
import { recordMovements } from '@/lib/historial-movimientos'
import { kilosForUnits, physicalUnits, round3 } from '@/lib/quantity'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

interface RefEvo {
  codtipmov: string
  nromov: string
  a_b_c: string
  codter: string
}

interface PedidoEntregadoPayload {
  tipo_evento: 'pedido_entregado'
  ref_evo: RefEvo
  fecha: string
  estado: string
  articulos?: Array<{
    codart: string
    item: number
    cantidad: number
  }>
}

export async function POST(request: NextRequest) {
  try {
    const headersList = await headers()
    const body = await request.text()

    console.log('📥 Entregas webhook received')
    console.log('📥 Body:', body.substring(0, 500))

    // Configuración de seguridad
    const webhookSecret = process.env.EVO_WEBHOOK_SECRET
    if (!webhookSecret) {
      console.error('❌ EVO_WEBHOOK_SECRET not configured')
      return NextResponse.json(
        { error: 'Server configuration error' },
        { status: 500 }
      )
    }

    // Verificar autenticación (solo Bearer token para facilitar integración con EVO)
    const verifyWebhook = createWebhookVerifier({
      secret: webhookSecret,
      enableHmac: false,  // Desactivar HMAC temporalmente
      enableBearerToken: true
    })

    const verification = await verifyWebhook(headersList, body)

    if (!verification.valid) {
      console.error('❌ Webhook authentication failed:', verification.error)
      return NextResponse.json(
        {
          error: 'Unauthorized',
          details: verification.error
        },
        { status: 401 }
      )
    }

    console.log('✅ Entregas webhook authentication successful')

    // Parsear el payload del body que ya leímos
    const payload: PedidoEntregadoPayload = JSON.parse(body)
    console.log('📦 Payload:', JSON.stringify(payload, null, 2))

    // Generar id_evento único para idempotencia (ya no viene en el payload)
    const id_evento = `pedido_entregado_${payload.ref_evo.nromov}_${payload.fecha}_${Date.now()}`

    // Validar estructura básica
    if (!payload.ref_evo || !payload.ref_evo.nromov) {
      return NextResponse.json(
        { error: 'Invalid payload structure' },
        { status: 400 }
      )
    }

    const { ref_evo } = payload
    if (!ref_evo.codtipmov || !ref_evo.nromov || !ref_evo.a_b_c || !ref_evo.codter) {
      return NextResponse.json(
        { error: 'Invalid ref_evo structure' },
        { status: 400 }
      )
    }

    // Procesar en background con after()
    after(async () => {
      try {
        await processPedidoEntregado(payload, id_evento)
      } catch (error) {
        console.error('Error in after() processing:', error)
      }
    })

    return NextResponse.json({
      success: true,
      message: 'Delivery accepted for processing',
      id_evento: id_evento,
      id_pedido: payload.ref_evo.nromov
    })

  } catch (error) {
    console.error('Delivery webhook error:', error)
    return NextResponse.json(
      { 
        error: 'Internal server error',
        message: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}

async function processPedidoEntregado(payload: PedidoEntregadoPayload, id_evento: string) {
  console.log('🔄 Processing pedido entregado:', payload.ref_evo.nromov)
  const supabase = createAdminClient()
  const errors: string[] = []

  try {
    // Verificar idempotencia
    const { data: existingEvent } = await supabase
      .from('evo_events')
      .select('id')
      .eq('id_evento', id_evento)
      .maybeSingle()

    if (existingEvent) {
      console.log('⏭️ Event already processed:', id_evento)
      return
    }

    // Registrar evento inmediatamente
    await supabase
      .from('evo_events')
      .insert({
        id_evento: id_evento,
        tipo_evento: payload.tipo_evento,
        payload: payload,
        processed_at: new Date().toISOString(),
        success: null,
        errors: null
      })

    console.log('🔍 Looking for order:', payload.ref_evo.nromov)

    // Buscar el pedido
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select(`
        id,
        status,
        client_id,
        order_number,
        ref_evo,
        evo_data,
        order_lines(
          id,
          quantity,
          evo_unit_weight,
          product:products(evo_product_id, code, name)
        ),
        cut_orders!cut_orders_order_id_fkey(
          id,
          status,
          quantity_requested,
          quantity_cut,
          quantity_delivered,
          assigned_inventory_id,
          material_base_id,
          product_id,
          product:products!cut_orders_product_id_fkey(evo_product_id, code, name)
        ),
        preparation_items(
          id,
          product_id,
          quantity_requested,
          quantity_prepared,
          quantity_delivered,
          assigned_inventory_id,
          status,
          product:products(evo_product_id, code, name)
        )
      `)
      .eq('evo_order_id', payload.ref_evo.nromov)
      .maybeSingle()

    if (orderError || !order) {
      console.error('❌ Order not found:', orderError)
      errors.push('Order not found')
      await updateEventStatus(supabase, id_evento, false, errors)
      return
    }

    console.log('✅ Order found:', order.id, 'status:', order.status)

    // Validar que el pedido esté en un estado desde el que tenga sentido entregar.
    // Incluye 'parcialmente_entregado' para permitir que una entrega posterior
    // complete lo que falta (si no, un pedido con una primera entrega parcial
    // nunca podría recibir el resto). 'modificado' (ampliación de EVO sin aprobar)
    // también: lo ya aprobado puede estar listo y EVO puede entregarlo.
    const deliverableStatuses = ['en_corte', 'finalizado', 'modificado', 'parcialmente_entregado']
    if (!deliverableStatuses.includes(order.status)) {
      console.log('❌ Order status is not deliverable:', order.status)
      errors.push(`Order must be in one of [${deliverableStatuses.join(', ')}] status to be delivered, current status: ${order.status}`)
      await updateEventStatus(supabase, id_evento, false, errors)
      return
    }

    console.log('✅ Order status is valid, proceeding with delivery')

    // Buscar eventos de entrega anteriores para este pedido
    const { data: previousDeliveries } = await supabase
      .from('evo_events')
      .select('payload')
      .eq('order_id', order.id)
      .eq('tipo_evento', 'pedido_entregado')
      .eq('success', true)
      .neq('id_evento', id_evento) // Excluir el evento actual
      .order('processed_at', { ascending: true })

    // Calcular entregas acumuladas
    const accumulatedDeliveries = new Map<string, number>()
    
    // Sumar entregas anteriores
    for (const prevEvent of previousDeliveries || []) {
      const prevPayload = prevEvent.payload as any
      if (prevPayload.articulos) {
        for (const articulo of prevPayload.articulos) {
          const currentQty = accumulatedDeliveries.get(articulo.codart) || 0
          accumulatedDeliveries.set(articulo.codart, currentQty + articulo.cantidad)
        }
      }
    }

    // Sumar entrega actual
    if (payload.articulos && payload.articulos.length > 0) {
      for (const articulo of payload.articulos) {
        const currentQty = accumulatedDeliveries.get(articulo.codart) || 0
        accumulatedDeliveries.set(articulo.codart, currentQty + articulo.cantidad)
      }
    }

    console.log('📦 Accumulated deliveries:', Object.fromEntries(accumulatedDeliveries))

    // Verificar si es entrega completa comparando acumulado vs pedido
    let isCompleteDelivery = true
    let isPartialDelivery = false

    for (const line of order.order_lines || []) {
      const product = Array.isArray(line.product) ? line.product[0] : line.product
      if (!product || !product.evo_product_id) continue

      const accumulatedQty = accumulatedDeliveries.get(product.evo_product_id) || 0
      // EVO entrega en las unidades del pedido; lo que va por peso está guardado en kilos
      const requestedQty = physicalUnits(line.quantity, line.evo_unit_weight)

      console.log(`📦 Product ${product.evo_product_id}: accumulated=${accumulatedQty}, requested=${requestedQty}`)

      if (accumulatedQty < requestedQty) {
        isCompleteDelivery = false
      }
      if (accumulatedQty > 0 && accumulatedQty < requestedQty) {
        isPartialDelivery = true
      }
    }

    console.log(`📦 Delivery type: ${isCompleteDelivery ? 'COMPLETA' : (isPartialDelivery ? 'PARCIAL' : 'SIN ARTÍCULOS')}`)

    // Un remito sin detalle de artículos es la entrega de todo lo pendiente,
    // también después de una o varias entregas parciales.
    if (!payload.articulos || payload.articulos.length === 0) {
      isCompleteDelivery = true
    }

    // Si es entrega parcial, procesar con lógica de retirada parcial
    if (!isCompleteDelivery) {
      console.log('🔄 Processing partial delivery...')
      const articlesForPartial = payload.articulos?.map(a => ({ id_articulo: a.codart, cantidad: a.cantidad })) || []
      await processPartialDelivery(supabase, order, articlesForPartial, payload, errors)
      await updateEventStatus(supabase, id_evento, errors.length === 0, errors.length > 0 ? errors : null, order.id)
      return
    }

    // Si es entrega completa, continuar con la lógica actual
    console.log('🔄 Processing complete delivery...')

    // Actualizar estado del pedido a "entregado"
    // Fusionar evo_data en vez de sobrescribirlo: conserva el payload original
    // de pedido_creado (items, cliente, fecha) en vez de perderlo.
    console.log('🔄 Updating order status to entregado...')
    const deliveredAtIso = new Date().toISOString()
    const { error: updateError } = await supabase
      .from('orders')
      .update({
        status: 'entregado',
        delivered_at: deliveredAtIso,
        evo_data: {
          ...(order.evo_data || {}),
          delivery: {
            delivered_at: deliveredAtIso,
            articulos: payload.articulos || null,
            ref_evo: payload.ref_evo
          }
        }
      })
      .eq('id', order.id)

    if (updateError) {
      console.error('❌ Error updating order status:', updateError)
      errors.push(`Error updating order status: ${updateError.message}`)
      await updateEventStatus(supabase, id_evento, false, errors)
      return
    }

    console.log('✅ Order status updated successfully')

    // Registrar en delivery_history (antes solo lo hacía el flujo manual
    // markOrderAsDelivered; el webhook real de EVO no dejaba rastro de auditoría)
    const { error: historyInsertError } = await supabase
      .from('delivery_history')
      .insert({
        order_id: order.id,
        previous_status: order.status,
        delivered_at: deliveredAtIso,
        is_active: true,
        stock_consumed: payload.articulos || [],
      })

    if (historyInsertError) {
      console.error('⚠️ Error registrando delivery_history (no bloqueante):', historyInsertError)
    }

    // Liberar stock reservado (stock_total lo actualiza EVO vía stock_actualizado)
    // IMPORTANTE: NO modificamos stock_total aquí - EVO es la fuente de verdad
    // y enviará stock_actualizado en tiempo real con el valor correcto
    console.log('🔄 Processing stock reservation release...')
    // Liberar la reserva de lo que queda sin entregar, en el inventario donde
    // está reservado de verdad: el material de cada corte (tras un cambio de
    // tamaño es otra chapa) o el asignado a cada preparación. Antes se liberaba
    // por producto pedido, lo que dejaba reservas colgadas en el material real
    // y, tras una entrega parcial, liberaba dos veces lo ya entregado.
    const pendientes: Array<{ table: 'cut_orders' | 'preparation_items'; id: string; inventoryId: string | null; fallbackProductId: string | null; amount: number; done: number }> = []
    for (const co of order.cut_orders || []) {
      const amount = (co.quantity_cut || 0) - (co.quantity_delivered || 0)
      if (amount > 0) pendientes.push({ table: 'cut_orders', id: co.id, inventoryId: co.assigned_inventory_id, fallbackProductId: co.material_base_id || null, amount, done: co.quantity_cut || 0 })
    }
    for (const pi of order.preparation_items || []) {
      const amount = (pi.quantity_prepared || 0) - (pi.quantity_delivered || 0)
      if (amount > 0) pendientes.push({ table: 'preparation_items', id: pi.id, inventoryId: pi.assigned_inventory_id, fallbackProductId: null, amount, done: pi.quantity_prepared || 0 })
    }
    for (const item of pendientes) {
      let inventory: { id: string; product_id: string; stock_reservado: number | null } | null = null
      if (item.inventoryId) {
        inventory = (await supabase.from('inventory').select('id, product_id, stock_reservado').eq('id', item.inventoryId).maybeSingle()).data
      } else if (item.fallbackProductId) {
        inventory = (await supabase.from('inventory').select('id, product_id, stock_reservado').eq('product_id', item.fallbackProductId).maybeSingle()).data
      }
      if (!inventory) {
        // Sin stock asignado (aprobado en pausa): no hay reserva que liberar, solo se marca entregado
        await supabase.from(item.table).update({ quantity_delivered: item.done }).eq('id', item.id)
        continue
      }
      const { error: unreserveError } = await supabase.rpc('unreserve_stock', { p_inventory_id: inventory.id, p_quantity: item.amount })
      if (unreserveError) {
        errors.push(`Error releasing stock for ${item.table} ${item.id}: ${unreserveError.message}`)
        continue
      }
      await supabase.from(item.table).update({ quantity_delivered: item.done }).eq('id', item.id)
      // Movimiento de salida (solo auditoría; stock_total lo actualiza EVO vía stock_actualizado)
      await supabase.from('stock_movements').insert({
        product_id: inventory.product_id,
        movement_type: 'salida',
        quantity: item.amount,
        stock_before: inventory.stock_reservado || 0,
        stock_after: Math.max(0, (inventory.stock_reservado || 0) - item.amount),
        reference_id: order.id,
        reference_type: 'order',
        notes: `Salida por entrega del pedido ${payload.ref_evo.nromov} - stock_total actualizado por EVO`
      })
    }
    // Historial: unidades entregadas al cliente (solo lo no entregado antes)
    const itemProduct = new Map<string, string>()
    for (const co of order.cut_orders || []) itemProduct.set(co.id, co.product_id)
    for (const pi of order.preparation_items || []) itemProduct.set(pi.id, pi.product_id)
    await recordMovements(supabase, pendientes.map(item => ({
      productId: itemProduct.get(item.id)!, type: 'entrega' as const, units: item.amount,
      clientId: order.client_id, orderId: order.id, orderNumber: order.order_number,
      source: 'webhook_entrega', sourceRef: `${id_evento}:${item.id}`,
    })))

    // Marcar reservas de stock como inactivas
    console.log('🔄 Marking stock reservations as inactive...')
    await supabase
      .from('stock_reservations')
      .update({ is_active: false })
      .eq('order_id', order.id)
      .eq('is_active', true)

    console.log('✅ Stock reservations marked as inactive')

    console.log(`✅ Pedido ${payload.ref_evo.nromov} processed: ${errors.length} errors`)

    await updateEventStatus(
      supabase,
      id_evento,
      errors.length === 0,
      errors.length > 0 ? errors : null,
      order.id
    )

  } catch (error) {
    console.error('❌ Error processing pedido entregado:', error)
    await updateEventStatus(
      supabase,
      id_evento,
      false,
      [error instanceof Error ? error.message : 'Unknown error']
    )
  }
}

/**
 * Procesa una entrega parcial de un pedido.
 * Actualiza quantity_delivered y consume stock reservado.
 */
async function processPartialDelivery(
  supabase: ReturnType<typeof createAdminClient>,
  order: any,
  deliveredArticles: Array<{ id_articulo: string; cantidad: number }>,
  payload: any,
  errors: string[]
) {
  console.log(`🔄 Processing partial delivery for order ${order.id}`)

  // Crear mapa de artículos entregados
  const deliveredItems = new Map<string, number>()
  for (const articulo of deliveredArticles) {
    deliveredItems.set(articulo.id_articulo, articulo.cantidad)
  }

  const deliveredForHistory: Array<{ productId: string; units: number }> = []

  // Procesar cada artículo entregado
  for (const [idArticulo, cantidadEntregada] of deliveredItems) {
    console.log(`\n📦 Processing article: ${idArticulo} x ${cantidadEntregada}`)

    try {
      // Buscar el producto
      const { data: product } = await supabase
        .from('products')
        .select('id, code, name')
        .eq('evo_product_id', idArticulo)
        .maybeSingle()

      if (!product) {
        errors.push(`Product not found: ${idArticulo}`)
        console.error(`❌ Product not found: ${idArticulo}`)
        continue
      }

      console.log(`   Found product: ${product.code} - ${product.name}`)

      // Buscar cut_orders con unidades cortadas de este pedido y producto
      const { data: cutOrders } = await supabase
        .from('cut_orders')
        .select('id, quantity_cut, quantity_delivered, assigned_inventory_id, status')
        .eq('order_id', order.id)
        .eq('product_id', product.id)
        .gt('quantity_cut', 0)
        .order('created_at', { ascending: true })

      // Buscar preparation_items con unidades preparadas
      const { data: prepItems } = await supabase
        .from('preparation_items')
        .select('id, quantity_prepared, quantity_delivered, assigned_inventory_id, evo_unit_weight, status')
        .eq('order_id', order.id)
        .eq('product_id', product.id)
        .gt('quantity_prepared', 0)
        .order('created_at', { ascending: true })

      console.log(`   Found ${cutOrders?.length || 0} cut_orders, ${prepItems?.length || 0} preparation_items`)

      // Marcar como entregadas las unidades
      let remainingToDeliver = cantidadEntregada
      let deliveredCutQuantity = 0
      let deliveredPrepQuantity = 0

      // Primero procesar cut_orders
      if (cutOrders && cutOrders.length > 0) {
        for (const co of cutOrders) {
          if (remainingToDeliver <= 0) break

          const available = (co.quantity_cut || 0) - (co.quantity_delivered || 0)
          if (available <= 0) continue

          const toDeliver = Math.min(available, remainingToDeliver)
          const newDelivered = (co.quantity_delivered || 0) + toDeliver

          const { error: updateError } = await supabase
            .from('cut_orders')
            .update({ quantity_delivered: newDelivered })
            .eq('id', co.id)

          if (updateError) {
            errors.push(`Error updating cut_order ${co.id}: ${updateError.message}`)
          } else {
            console.log(`   ✅ Cut order ${co.id}: delivered ${toDeliver} (${newDelivered}/${co.quantity_cut})`)
            remainingToDeliver -= toDeliver
            deliveredCutQuantity += toDeliver

            // Consumir stock reservado
            if (co.assigned_inventory_id) {
              for (let i = 0; i < toDeliver; i++) {
                const { error: consumeError } = await supabase.rpc('consume_reserved_stock', {
                  p_inventory_id: co.assigned_inventory_id
                })
                if (consumeError) {
                  console.error(`   ❌ Error consuming stock: ${consumeError.message}`)
                  errors.push(`Error consuming stock for cut_order ${co.id}: ${consumeError.message}`)
                } else {
                  console.log(`   📦 Stock consumed for unit ${i + 1}/${toDeliver}`)
                }
              }
            }
          }
        }
      }

      // Luego procesar preparation_items
      if (prepItems && prepItems.length > 0 && remainingToDeliver > 0) {
        for (const pi of prepItems) {
          if (remainingToDeliver <= 0) break

          const available = round3(Number(pi.quantity_prepared || 0) - Number(pi.quantity_delivered || 0))
          if (available <= 0) continue

          // Lo que va por peso («Ud:») está en kilos: las unidades que entrega
          // EVO se pasan a kilos en proporción (sin peso, es la misma cantidad)
          const toDeliver = kilosForUnits(remainingToDeliver, pi.evo_unit_weight, available)
          if (toDeliver <= 0) continue
          const newDelivered = round3(Number(pi.quantity_delivered || 0) + toDeliver)

          const { error: updateError } = await supabase
            .from('preparation_items')
            .update({ quantity_delivered: newDelivered })
            .eq('id', pi.id)

          if (updateError) {
            errors.push(`Error updating preparation_item ${pi.id}: ${updateError.message}`)
          } else {
            console.log(`   ✅ Prep item ${pi.id}: delivered ${toDeliver} (${newDelivered}/${pi.quantity_prepared})`)
            remainingToDeliver = round3(remainingToDeliver - physicalUnits(toDeliver, pi.evo_unit_weight))
            deliveredPrepQuantity = round3(deliveredPrepQuantity + toDeliver)

            // Consumir stock reservado
            if (pi.assigned_inventory_id) {
              if (Number.isInteger(toDeliver) && !pi.evo_unit_weight) {
                for (let i = 0; i < toDeliver; i++) {
                  const { error: consumeError } = await supabase.rpc('consume_reserved_stock', {
                    p_inventory_id: pi.assigned_inventory_id
                  })
                  if (consumeError) {
                    console.error(`   ❌ Error consuming stock: ${consumeError.message}`)
                    errors.push(`Error consuming stock for preparation_item ${pi.id}: ${consumeError.message}`)
                  } else {
                    console.log(`   📦 Stock consumed for unit ${i + 1}/${toDeliver}`)
                  }
                }
              } else {
                // En kilos o con decimales no se puede ir de uno en uno: se libera la
                // reserva exacta, como en la entrega completa (el total lo pone EVO)
                const { error: unreserveError } = await supabase.rpc('unreserve_stock', {
                  p_inventory_id: pi.assigned_inventory_id,
                  p_quantity: toDeliver
                })
                if (unreserveError) {
                  console.error(`   ❌ Error releasing stock: ${unreserveError.message}`)
                  errors.push(`Error releasing stock for preparation_item ${pi.id}: ${unreserveError.message}`)
                }
              }
            }
          }
        }
      }

      // Historial en la misma medida que el stock: lo preparado por peso, en kilos
      const deliveredQuantity = round3(deliveredCutQuantity + deliveredPrepQuantity)
      if (deliveredQuantity > 0) {
        deliveredForHistory.push({ productId: product.id, units: deliveredQuantity })
      }

      // Advertir si no se pudo entregar todo
      if (remainingToDeliver > 0) {
        const warning = `⚠️ Could not deliver ${remainingToDeliver} units of ${idArticulo} - not enough prepared items`
        console.warn(warning)
        errors.push(warning)
      }

    } catch (error) {
      const errorMsg = `Error processing article ${idArticulo}: ${error instanceof Error ? error.message : 'Unknown error'}`
      console.error(`❌ ${errorMsg}`)
      errors.push(errorMsg)
    }
  }

  // Historial: unidades entregadas al cliente en esta entrega parcial
  await recordMovements(supabase, deliveredForHistory.map(d => ({
    productId: d.productId, type: 'entrega' as const, units: d.units,
    clientId: order.client_id, orderId: order.id, orderNumber: order.order_number,
    source: 'webhook_entrega', sourceRef: `${payload.ref_evo?.nromov}:${payload.fecha}:${d.productId}`,
  })))

  // Registrar actividad en el historial
  const totalDelivered = payload.articulos.reduce((sum: number, art: any) => sum + art.cantidad, 0)
  await logPartialDeliveryActivity(supabase, order.id, payload.articulos, totalDelivered)

  // Marcar el pedido como parcialmente entregado (no 'entregado', que es solo
  // para la entrega completa) para que quede reflejado en la lista/detalle
  // en vez de quedarse "atascado" visualmente en en_corte/finalizado.
  if (order.status !== 'parcialmente_entregado') {
    const { error: statusUpdateError } = await supabase
      .from('orders')
      .update({ status: 'parcialmente_entregado' })
      .eq('id', order.id)

    if (statusUpdateError) {
      console.error('❌ Error updating order status to parcialmente_entregado:', statusUpdateError)
      errors.push(`Error updating order status: ${statusUpdateError.message}`)
    }
  }

  console.log(`✅ Partial delivery processed with ${errors.length} errors`)
}

async function updateEventStatus(
  supabase: ReturnType<typeof createAdminClient>,
  idEvento: string,
  success: boolean,
  errors: string[] | null,
  orderId?: string
) {
  try {
    const update: any = {
      success,
      errors,
      processed_at: new Date().toISOString()
    }
    if (orderId) update.order_id = orderId

    await supabase
      .from('evo_events')
      .update(update)
      .eq('id_evento', idEvento)
  } catch (error) {
    console.error('Failed to update event status:', error)
  }
}

async function logPartialDeliveryActivity(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
  articles: any[],
  totalDelivered: number
) {
  try {
    const itemsDelivered = articles.map(art => ({
      product_code: art.codart,
      quantity: art.cantidad
    }))

    await supabase
      .from('order_activity_log')
      .insert({
        order_id: orderId,
        activity_type: 'partial_delivery',
        description: `Retirada parcial desde EVO: ${totalDelivered} unidades entregadas`,
        metadata: {
          action: 'partial_delivery_from_evo',
          items_delivered: itemsDelivered,
          total_delivered: totalDelivered,
          source: 'evo_webhook'
        }
      })

    console.log('✅ Activity logged for partial delivery')
  } catch (error) {
    console.error('Failed to log activity:', error)
  }
}
