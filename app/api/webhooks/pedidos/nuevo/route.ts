import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { headers } from 'next/headers'
import { createWebhookVerifier } from '@/lib/webhook-security'
import { applyOrderModification, MODIFIABLE_APPROVED_STATUSES, storedItemQuantity } from '@/lib/order-modification'
import { approveOrderOnHold, updateOrderStatus } from '@/app/actions/orders'
import { isMostrador, shouldAutoApprove } from '@/lib/mostrador'
import { cleanEvoDescription } from '@/lib/line-description'
import { runAsSystem } from '@/lib/auth/guards'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

interface RefEvo {
  codtipmov: string
  nromov: string
  a_b_c: string
  codter: string
}

interface PedidoNuevoPayload {
  id_evento: string
  // EVO envía las modificaciones como 'pedido_creado' o 'pedido_modificado' según
  // la versión; no se usa para decidir nada (ver processPedidoNuevo)
  tipo_evento: 'pedido_creado' | 'pedido_modificado'
  id_pedido: string
  ref_evo: RefEvo
  fecha: string
  cliente: {
    nombre: string
    id_cliente: string
  }
  items: Array<{
    id_articulo: string
    cantidad: number
    nro_item?: number
    descripcion?: string
  }>
  estado?: 'nuevo' | 'pendiente'
}

// Función para parsear formato PHP array (print_r)
function parsePhpArrayFormat(text: string): PedidoNuevoPayload {
  const result: Record<string, any> = {}
  const lines = text.split('\n')
  const stack: Array<{ obj: Record<string, any>, key: string | null }> = [{ obj: result, key: null }]

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()

    if (line === 'Array' || line === '(' || line === ')') {
      if (line === 'Array') {
        // Nueva array
        const current = stack[stack.length - 1]
        if (current.key !== null) {
          const newArray: any[] = []
          current.obj[current.key] = newArray
          stack.push({ obj: newArray, key: null })
        }
      } else if (line === ')') {
        // Cerrar array
        stack.pop()
      }
      continue
    }

    // Parsear líneas tipo [key] => value
    const match = line.match(/^\[([^\]]+)\]\s*=>\s*(.*)$/)
    if (match) {
      const key = match[1]
      const value = match[2].trim()

      const current = stack[stack.length - 1]

      if (value === 'Array') {
        // El valor es un array, se procesará en la siguiente línea
        stack.push({ obj: current.obj, key })
      } else {
        // Valor simple
        // Convertir a número si es posible
        const numValue = parseFloat(value)
        current.obj[key] = !isNaN(numValue) && value === numValue.toString() ? numValue : value
      }
    }
  }

  return result as PedidoNuevoPayload
}

export async function POST(request: NextRequest) {
  try {
    const headersList = await headers()
    const body = await request.text()
    const contentType = headersList.get('content-type') || ''

    console.log('📥 Webhook recibido, Content-Type:', contentType)
    console.log('📥 Body recibido:', body.substring(0, 500))

    // Configuración de seguridad
    const webhookSecret = process.env.EVO_WEBHOOK_SECRET
    if (!webhookSecret) {
      console.error('❌ EVO_WEBHOOK_SECRET not configured')
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500 })
    }

    const verifyWebhook = createWebhookVerifier({
      secret: webhookSecret,
      enableHmac: false,
      enableBearerToken: true
    })

    const verification = await verifyWebhook(headersList, body)

    if (!verification.valid) {
      console.error('❌ Webhook authentication failed:', verification.error)
      return NextResponse.json(
        { error: 'Unauthorized', details: verification.error },
        { status: 401 }
      )
    }

    console.log('✅ Pedidos webhook authentication successful')

    // Intentar parsear el payload: JSON o PHP array format
    let payload: PedidoNuevoPayload

    if (contentType.includes('application/json')) {
      payload = JSON.parse(body)
    } else {
      // Intentar parsear como PHP array format (print_r)
      try {
        payload = parsePhpArrayFormat(body)
      } catch (e) {
        console.error('❌ Error parseando PHP array format:', e)
        // Si falla, intentar como JSON por defecto
        try {
          payload = JSON.parse(body)
        } catch (jsonError) {
          console.error('❌ Error parseando JSON:', jsonError)
          return NextResponse.json({ error: 'Invalid payload format' }, { status: 400 })
        }
      }
    }

    console.log('📦 Payload parseado:', JSON.stringify(payload, null, 2))

    const supabase = createAdminClient()

    // Validación
    if (!payload.id_evento || !payload.id_pedido || !payload.ref_evo || !payload.items) {
      return NextResponse.json({ error: 'Invalid payload structure' }, { status: 400 })
    }

    const { ref_evo } = payload
    if (!ref_evo.codtipmov || !ref_evo.nromov || !ref_evo.a_b_c || !ref_evo.codter) {
      return NextResponse.json({ error: 'Invalid ref_evo structure' }, { status: 400 })
    }

    // Idempotencia: EVO reutiliza id_evento al modificar un pedido (lo borra y lo
    // vuelve a crear), así que la clave es id_evento + fecha. Un reintento del
    // mismo envío trae la misma fecha; una modificación nueva, otra distinta.
    const eventKey = payload.fecha ? `${payload.id_evento}|${payload.fecha}` : payload.id_evento

    const { data: existingEvents } = await supabase
      .from('evo_events')
      .select('id, id_evento, payload')
      .in('id_evento', [eventKey, payload.id_evento])

    // Las filas anteriores a este cambio se guardaron con el id_evento sin fecha
    const existingEvent = (existingEvents || []).find(e =>
      e.id_evento === eventKey || (e.payload as any)?.fecha === payload.fecha
    )

    if (existingEvent) {
      console.log(`⏭️ Event ${payload.id_evento} already processed`)
      return NextResponse.json({
        success: true,
        message: 'Event already processed',
        id_evento: payload.id_evento
      })
    }

    // Registrar evento inmediatamente
    const { error: insertEventError } = await supabase
      .from('evo_events')
      .insert({
        id_evento: eventKey,
        tipo_evento: payload.tipo_evento,
        payload: payload,
        processed_at: new Date().toISOString(),
        success: null,
        errors: null
      })

    if (insertEventError) {
      console.error('❌ Error inserting evo_event:', insertEventError)
      return NextResponse.json(
        { error: 'Error registering event', details: insertEventError.message },
        { status: 500 }
      )
    }

    console.log(`📥 Event ${payload.id_evento} registered for order ${payload.id_pedido}`)

    // Procesar en background con after()
    // Sin usuario: las acciones que llame (updateOrderStatus) se ejecutan como sistema
    after(async () => {
      try {
        await runAsSystem(() => processPedidoNuevo(payload, eventKey))
      } catch (error) {
        console.error('Error in after() processing:', error)
      }
    })

    return NextResponse.json({
      success: true,
      message: 'Pedido accepted for processing',
      id_evento: payload.id_evento,
      id_pedido: payload.id_pedido
    })

  } catch (error) {
    console.error('Pedido webhook error:', error)
    return NextResponse.json(
      { error: 'Internal server error', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    )
  }
}

async function processPedidoNuevo(payload: PedidoNuevoPayload, eventKey: string) {
  console.log(`🔄 Processing pedido ${payload.id_pedido}...`)
  const supabase = createAdminClient()
  const errors: string[] = []
  const { ref_evo } = payload

  try {
    // Verificar si el pedido ya existe → MODIFICACIÓN DE PEDIDO
    // EVO modifica un pedido borrándolo y volviéndolo a crear con el mismo
    // id_pedido, así que `items` es siempre el estado completo nuevo.
    const { data: existingOrder } = await supabase
      .from('orders')
      .select('id, status, status_before_modification, evo_order_id')
      .eq('evo_order_id', payload.id_pedido)
      .maybeSingle()

    if (existingOrder) {
      console.log(`🔄 Order ${payload.id_pedido} already exists (status: ${existingOrder.status}). Applying modification...`)

      if (existingOrder.status !== 'nuevo' && !MODIFIABLE_APPROVED_STATUSES.includes(existingOrder.status)) {
        await updateEventStatus(
          supabase,
          eventKey,
          false,
          [`Modificación ignorada: el pedido está en estado '${existingOrder.status}'`],
          existingOrder.id
        )
        return
      }
    }

    // Crear o obtener cliente
    let clientId: string

    // Si EVO envía datos del cliente, usarlos
    if (payload.cliente.id_cliente) {
      const { data: existingClient } = await supabase
        .from('clients')
        .select('id')
        .eq('evo_client_id', payload.cliente.id_cliente)
        .maybeSingle()

      if (existingClient) {
        clientId = existingClient.id
        console.log(`✅ Found existing client by evo_client_id: ${clientId}`)
        // Si es MOSTRADO, asegurar que el nombre esté correcto
        if (isMostrador(ref_evo)) {
          let correctName = 'Cliente Mostrador'
          if (payload.cliente.nombre && payload.cliente.nombre !== 'SinNombre') {
            correctName = `Cliente Mostrador - ${payload.cliente.nombre}`
          }
          await supabase.from('clients').update({ business_name: correctName }).eq('id', clientId)
        }
      } else {
        // Lógica especial para MOSTRADO
        let clientName: string
        if (isMostrador(ref_evo)) {
          clientName = 'Cliente Mostrador'
          if (payload.cliente.nombre && payload.cliente.nombre !== 'SinNombre') {
            clientName = `Cliente Mostrador - ${payload.cliente.nombre}`
          }
        } else {
          clientName = payload.cliente.nombre || `Cliente ${ref_evo.codter}`
        }

        const { data: newClient, error: clientError } = await supabase
          .from('clients')
          .insert({
            evo_client_id: payload.cliente.id_cliente,
            business_name: clientName,
            is_active: true
          })
          .select('id')
          .single()

        if (clientError || !newClient) {
          throw new Error(`Error creating client: ${clientError?.message}`)
        }
        clientId = newClient.id
        console.log(`➕ Created new client: ${clientId}`)
      }
    } else {
      // Si EVO no envía datos del cliente, usar el código de tercero
      const { data: existingClient } = await supabase
        .from('clients')
        .select('id')
        .eq('evo_client_id', ref_evo.codter)
        .maybeSingle()

      if (existingClient) {
        clientId = existingClient.id
        console.log(`✅ Found existing client by codter: ${clientId}`)
      } else {
        // Lógica especial para MOSTRADO
        let clientName: string
        if (isMostrador(ref_evo)) {
          clientName = 'Cliente Mostrador'
          if (payload.cliente?.nombre && payload.cliente.nombre !== 'SinNombre') {
            clientName = `Cliente Mostrador - ${payload.cliente.nombre}`
          }
        } else {
          clientName = `Cliente ${ref_evo.codter}`
        }

        const { data: newClient, error: clientError } = await supabase
          .from('clients')
          .insert({
            evo_client_id: ref_evo.codter,
            business_name: clientName,
            is_active: true
          })
          .select('id')
          .single()

        if (clientError || !newClient) {
          throw new Error(`Error creating client: ${clientError?.message}`)
        }
        clientId = newClient.id
        console.log(`➕ Created new client from codter: ${clientId}`)
      }
    }

    // Mapear productos en bulk
    const allEvoIds = payload.items.map(i => i.id_articulo)
    console.log(`🔍 Fetching ${allEvoIds.length} products...`)

    const productIds = new Map<string, { id: string; category: string | null }>()

    const FETCH_BATCH = 200
    for (let i = 0; i < allEvoIds.length; i += FETCH_BATCH) {
      const batch = allEvoIds.slice(i, i + FETCH_BATCH)
      const { data: products, error: fetchError } = await supabase
        .from('products')
        .select('id, evo_product_id, category')
        .in('evo_product_id', batch)

      if (fetchError) {
        throw new Error(`Error fetching products: ${fetchError.message}`)
      }

      for (const p of products || []) {
        if (p.evo_product_id) {
          productIds.set(p.evo_product_id, { id: p.id, category: p.category })
        }
      }
    }

    // Productos no encontrados
    for (const item of payload.items) {
      if (!productIds.has(item.id_articulo)) {
        errors.push(`Product ${item.id_articulo} not found`)
      }
    }
    console.log(`   Found ${productIds.size}/${allEvoIds.length} products`)

    if (productIds.size === 0) {
      await updateEventStatus(supabase, eventKey, false, ['No valid products found', ...errors])
      return
    }

    const evoData = {
      ...payload,
      ref_evo,
      received_at: new Date().toISOString()
    }

    // Pedido ya aprobado: aplicar diferencias sin tocar lo que sigue igual
    if (existingOrder && existingOrder.status !== 'nuevo') {
      const { warnings, pendingApproval } = await applyOrderModification(
        supabase,
        existingOrder,
        payload.items,
        productIds
      )

      // Con ampliación pendiente el pedido pasa a 'modificado' (hay que volver a
      // aprobarlo), guardando el estado real al que volver. Si EVO retira la
      // ampliación antes de aprobarla, vuelve solo a ese estado.
      const realStatus = existingOrder.status === 'modificado'
        ? existingOrder.status_before_modification || 'aprobado'
        : existingOrder.status

      await supabase
        .from('orders')
        .update({
          client_id: clientId,
          evo_data: evoData,
          ref_evo: ref_evo,
          notes: `Pedido modificado desde EVO - ${ref_evo.codtipmov} ${ref_evo.nromov}` +
            (pendingApproval ? ' (ampliación pendiente de aprobar)' : ''),
          status: pendingApproval ? 'modificado' : realStatus,
          status_before_modification: pendingApproval ? realStatus : null,
        })
        .eq('id', existingOrder.id)

      // Las reducciones pueden completar un pedido que la planta ya había empezado.
      // 'aprobado' y 'aprobado_en_pausa' no se recalculan (updateOrderStatus los
      // pasaría a 'en_corte' por tener cortes pendientes). En 'modificado',
      // updateOrderStatus actualiza status_before_modification.
      if (realStatus === 'en_corte' || realStatus === 'finalizado') {
        try {
          await updateOrderStatus(existingOrder.id)
        } catch (statusError) {
          console.error('Error recalculating order status:', statusError)
        }
      }

      const allErrors = [...errors, ...warnings]
      console.log(`\n✅ Pedido ${payload.id_pedido} modified: ${allErrors.length} warnings/errors, pending approval: ${pendingApproval}`)
      await updateEventStatus(
        supabase,
        eventKey,
        errors.length === 0,
        allErrors.length > 0 ? allErrors : null,
        existingOrder.id
      )
      return
    }

    let order: { id: string }

    if (existingOrder) {
      // Pedido aún sin aprobar: no hay stock reservado, se sustituyen las líneas
      console.log(`♻️ Replacing lines of order ${existingOrder.id} (status nuevo)...`)

      const { error: prepDeleteError } = await supabase
        .from('preparation_items')
        .delete()
        .eq('order_id', existingOrder.id)
      if (prepDeleteError) {
        throw new Error(`Error deleting preparation_items: ${prepDeleteError.message}`)
      }

      const { error: linesDeleteError } = await supabase
        .from('order_lines')
        .delete()
        .eq('order_id', existingOrder.id)
      if (linesDeleteError) {
        throw new Error(`Error deleting order lines: ${linesDeleteError.message}`)
      }

      const { error: orderUpdateError } = await supabase
        .from('orders')
        .update({
          client_id: clientId,
          notes: `Pedido modificado desde EVO - ${ref_evo.codtipmov} ${ref_evo.nromov}`,
          evo_data: evoData,
          ref_evo: ref_evo
        })
        .eq('id', existingOrder.id)
      if (orderUpdateError) {
        throw new Error(`Error updating order: ${orderUpdateError.message}`)
      }

      order = { id: existingOrder.id }
    } else {
      // Crear pedido siempre con status 'nuevo'
      // Las cut_orders se crean solo al aprobar el pedido
      const initialStatus = 'nuevo'
      console.log(`➕ Creating order with status ${initialStatus}...`)

      const { data: newOrder, error: orderError } = await supabase
        .from('orders')
        .insert({
          evo_order_id: payload.id_pedido,
          order_number: payload.id_pedido,
          client_id: clientId,
          status: initialStatus,
          notes: `Pedido recibido desde EVO - ${ref_evo.codtipmov} ${ref_evo.nromov}`,
          evo_data: evoData,
          created_by: null,
          ref_evo: ref_evo
        })
        .select('id')
        .single()

      if (orderError || !newOrder) {
        throw new Error(`Error creating order: ${orderError?.message}`)
      }
      order = newOrder
      console.log(`✅ Order created: ${order.id}`)
    }

    // Crear líneas del pedido en bulk
    const orderLines = payload.items
      .filter(item => productIds.has(item.id_articulo))
      .map(item => {
        // Con «Ud:» la línea se guarda en kilos y con su peso por unidad
        const stored = storedItemQuantity(item)
        return {
          order_id: order.id,
          product_id: productIds.get(item.id_articulo)!.id,
          quantity: stored.quantity,
          unit_price: 0,
          subtotal: 0,
          evo_item_number: item.nro_item != null ? String(item.nro_item) : null,
          evo_description: cleanEvoDescription(item.descripcion),
          evo_unit_weight: stored.unitWeight
        }
      })

    if (orderLines.length > 0) {
      const { error: linesError } = await supabase
        .from('order_lines')
        .insert(orderLines)

      if (linesError) {
        throw new Error(`Error creating order lines: ${linesError.message}`)
      }
      console.log(`✅ Created ${orderLines.length} order lines`)
    }

    // Mostrador: se aprueba al entrar (ver lib/mostrador.ts). En ese caso no se
    // crean aquí las preparaciones provisionales: las crea la aprobación con su
    // línea y su stock, y si no quedarían duplicadas.
    const missingProducts = payload.items.filter(i => !productIds.has(i.id_articulo)).length
    const autoApprove = shouldAutoApprove({ refEvo: ref_evo, missingProducts })

    // NOTA: Las cut_orders se crean solo cuando se acepta el pedido, no al recibirlo
    // Crear preparation_items en bulk (para accesorios)
    const preparationItems: any[] = []

    for (const item of autoApprove ? [] : payload.items) {
      const product = productIds.get(item.id_articulo)
      if (!product) continue

      const requiresPreparation = product.category === 'accesorios' || (product.category?.includes('accesorio') ?? false)

      if (requiresPreparation) {
        const stored = storedItemQuantity(item)
        preparationItems.push({
          order_id: order.id,
          product_id: product.id,
          quantity_requested: stored.quantity,
          evo_unit_weight: stored.unitWeight,
          status: 'pendiente',
          ref_evo: ref_evo
        })
      }
    }

    if (preparationItems.length > 0) {
      const { error: prepError } = await supabase
        .from('preparation_items')
        .insert(preparationItems)

      if (prepError) {
        console.error('Error creating preparation_items:', prepError)
        errors.push(`Error creating preparation_items: ${prepError.message}`)
      } else {
        console.log(`✅ Created ${preparationItems.length} preparation_items`)
      }
    }

    if (autoApprove) {
      await autoApproveMostrador(supabase, order.id, errors)
    } else if (missingProducts > 0 && isMostrador(ref_evo)) {
      errors.push('Pedido de Mostrador sin aprobar automáticamente: hay artículos que no existen en RAM')
    }

    console.log(`\n✅ Pedido ${payload.id_pedido} processed: ${errors.length} errors`)

    await updateEventStatus(
      supabase,
      eventKey,
      errors.length === 0,
      errors.length > 0 ? errors : null,
      order.id
    )

  } catch (error) {
    console.error('❌ Error processing pedido:', error)
    await updateEventStatus(
      supabase,
      eventKey,
      false,
      [error instanceof Error ? error.message : 'Unknown error']
    )
  }
}

// Aprueba en pausa un pedido de Mostrador: se asigna lo que tiene stock y, si
// todo lo tenía, approveOrderOnHold lo deja ya en 'aprobado'. Si falla, el
// pedido se queda en 'nuevo' para aprobarlo a mano.
async function autoApproveMostrador(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
  errors: string[]
) {
  try {
    await approveOrderOnHold(orderId)
    const { data: o } = await supabase.from('orders').select('status').eq('id', orderId).single()
    const enPausa = o?.status === 'aprobado_en_pausa'
    await supabase.from('order_activity_log').insert({
      order_id: orderId,
      activity_type: 'auto_approved',
      description: enPausa
        ? 'Pedido de Mostrador aprobado automáticamente en pausa: falta asignar stock a alguna línea'
        : 'Pedido de Mostrador aprobado automáticamente: había stock de todo',
      metadata: { status: o?.status, origen: 'mostrador' },
    })
    console.log(`✅ Pedido de Mostrador ${orderId} aprobado automáticamente (${o?.status})`)
  } catch (error) {
    console.error('Error aprobando automáticamente el pedido de Mostrador:', error)
    errors.push('No se pudo aprobar automáticamente el pedido de Mostrador: queda pendiente de aprobar')
  }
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
