import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { headers } from 'next/headers'
import { createWebhookVerifier } from '@/lib/webhook-security'
import { recordMovements } from '@/lib/historial-movimientos'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

interface StockActualizadoPayload {
  id_evento: string
  tipo_evento: 'stock_actualizado'
  version: number
  timestamp: string
  items: Array<{
    id_articulo: string
    nombre?: string
    cantidad?: number
    stock?: number
    /** Unidad en la que va el stock: «KG» en lo que se vende por peso */
    unidad?: string
  }>
}

// Unidad del producto según lo que manda EVO: 'kg' o 'ud'. Si no la manda, null (no se toca).
function stockUnit(unidad: unknown): 'kg' | 'ud' | null {
  if (typeof unidad !== 'string' || !unidad.trim()) return null
  return /^k(g|ilo)/i.test(unidad.trim()) ? 'kg' : 'ud'
}

export async function POST(request: NextRequest) {
  try {
    const headersList = await headers()
    const body = await request.text()

    // Configuración de seguridad
    const webhookSecret = process.env.EVO_WEBHOOK_SECRET
    if (!webhookSecret) {
      console.error('❌ EVO_WEBHOOK_SECRET not configured')
      return NextResponse.json(
        { error: 'Server configuration error' },
        { status: 500 }
      )
    }

    // Verificar autenticación
    const verifyWebhook = createWebhookVerifier({
      secret: webhookSecret,
      enableHmac: false,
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

    console.log('✅ Webhook authentication successful')

    // Parsear el payload
    const payload: StockActualizadoPayload = JSON.parse(body)
    const supabase = createAdminClient()

    // Validar estructura básica
    if (!payload.id_evento || !payload.version || !payload.items) {
      return NextResponse.json(
        { error: 'Invalid payload structure' },
        { status: 400 }
      )
    }

    // Verificar idempotencia
    const { data: existingEvent } = await supabase
      .from('evo_events')
      .select('id')
      .eq('id_evento', payload.id_evento)
      .maybeSingle()

    if (existingEvent) {
      return NextResponse.json({
        success: true,
        message: 'Event already processed',
        id_evento: payload.id_evento
      })
    }

    // Registrar evento inmediatamente (con success=null hasta procesar)
    await supabase
      .from('evo_events')
      .insert({
        id_evento: payload.id_evento,
        tipo_evento: payload.tipo_evento,
        version: payload.version,
        payload: payload,
        processed_at: new Date().toISOString(),
        success: null,
        errors: null
      })

    console.log(`📥 Event ${payload.id_evento} registered. Items: ${payload.items.length}`)

    // Usar after() para procesar DESPUÉS de enviar la respuesta
    // Esto evita timeout de EVO y permite que el procesamiento continúe
    after(async () => {
      try {
        await processStockUpdate(payload)
      } catch (error) {
        console.error('Error in after() processing:', error)
      }
    })

    return NextResponse.json({
      success: true,
      message: 'Stock update accepted for processing',
      id_evento: payload.id_evento,
      version: payload.version,
      items_count: payload.items.length
    })

  } catch (error) {
    console.error('Stock webhook error:', error)
    return NextResponse.json(
      {
        error: 'Internal server error',
        message: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}

/**
 * Procesa la actualización de stock en bulk para máxima eficiencia.
 * En lugar de N queries por item, hace ~4 queries totales.
 */
async function processStockUpdate(payload: StockActualizadoPayload) {
  console.log(`🔄 Starting BULK processing for ${payload.items.length} items...`)
  const startTime = Date.now()
  const supabase = createAdminClient()
  const errors: string[] = []

  try {
    // 1. Deduplicar items por id_articulo (EVO puede enviar duplicados)
    const uniqueItems = Array.from(
      new Map(payload.items.map(item => [item.id_articulo, item])).values()
    )
    console.log(`🔍 Deduplicated items: ${payload.items.length} → ${uniqueItems.length}`)

    // 2. Obtener todos los productos existentes EN BATCHES (Supabase tiene límite de URL)
    const allEvoIds = uniqueItems.map(i => i.id_articulo)
    console.log(`🔍 Fetching existing products in batches...`)

    const existingByEvoId = new Map<string, { id: string; code: string; name: string; unit: string | null; evo_product_id: string }>()
    const FETCH_BATCH = 200

    for (let i = 0; i < allEvoIds.length; i += FETCH_BATCH) {
      const batch = allEvoIds.slice(i, i + FETCH_BATCH)
      const { data: existingProducts, error: fetchError } = await supabase
        .from('products')
        .select('id, code, name, unit, evo_product_id')
        .in('evo_product_id', batch)

      if (fetchError) {
        throw new Error(`Error fetching products batch ${i}: ${fetchError.message}`)
      }

      for (const p of existingProducts || []) {
        if (p.evo_product_id) {
          existingByEvoId.set(p.evo_product_id, p as any)
        }
      }
    }
    console.log(`   Found ${existingByEvoId.size} existing products`)

    // 3. Separar items en: crear nuevos vs actualizar existentes
    const toCreate: Array<{
      code: string
      evo_product_id: string
      name: string
      category: string
      unit: string
      is_active: boolean
    }> = []
    const toUpdateName: Array<{ id: string; name?: string; unit?: string }> = []
    const productsByEvoId = new Map<string, { id: string; code: string; name: string }>()

    for (const item of uniqueItems) {
      const existing = existingByEvoId.get(item.id_articulo)

      if (existing) {
        productsByEvoId.set(item.id_articulo, existing)

        // Actualizar nombre y unidad (kg / ud) si cambian
        const changes: { name?: string; unit?: string } = {}
        if (item.nombre && item.nombre !== existing.name) changes.name = item.nombre
        const unit = stockUnit(item.unidad)
        if (unit && unit !== existing.unit) changes.unit = unit
        if (changes.name || changes.unit) toUpdateName.push({ id: existing.id, ...changes })
      } else {
        toCreate.push({
          code: item.id_articulo,
          evo_product_id: item.id_articulo,
          name: item.nombre || `Producto ${item.id_articulo}`,
          category: 'chapa',
          unit: stockUnit(item.unidad) || 'ud',
          is_active: true
        })
      }
    }

    console.log(`   To create: ${toCreate.length}, To update name/unit: ${toUpdateName.length}`)

    // 4. Crear productos nuevos EN BATCHES de 100
    if (toCreate.length > 0) {
      console.log(`➕ Creating ${toCreate.length} new products...`)
      const BATCH_SIZE = 100
      for (let i = 0; i < toCreate.length; i += BATCH_SIZE) {
        const batch = toCreate.slice(i, i + BATCH_SIZE)
        const { data: created, error: createError } = await supabase
          .from('products')
          .insert(batch)
          .select('id, code, name, unit, evo_product_id')

        if (createError) {
          console.error(`   ❌ Error creating batch:`, createError)
          errors.push(`Error creating products batch: ${createError.message}`)
        } else if (created) {
          for (const p of created) {
            productsByEvoId.set(p.evo_product_id!, p)
          }
          console.log(`   ✅ Created batch ${Math.floor(i / BATCH_SIZE) + 1}: ${created.length} products`)
        }
      }
    }

    // 5. Actualizar nombres en batch (uno por uno pero rápido)
    if (toUpdateName.length > 0) {
      console.log(`📝 Updating ${toUpdateName.length} products (name/unit)...`)
      // Actualizar en paralelo en chunks
      const CHUNK_SIZE = 50
      for (let i = 0; i < toUpdateName.length; i += CHUNK_SIZE) {
        const chunk = toUpdateName.slice(i, i + CHUNK_SIZE)
        await Promise.all(
          chunk.map(({ id, ...changes }) =>
            supabase
              .from('products')
              .update(changes)
              .eq('id', id)
          )
        )
      }
      console.log(`   ✅ Names updated`)
    }

    // 6. Preparar upsert masivo de inventory
    const inventoryUpdates = uniqueItems
      .map(item => {
        const product = productsByEvoId.get(item.id_articulo)
        if (!product) {
          errors.push(`Product not found for ${item.id_articulo}`)
          return null
        }
        return {
          product_id: product.id,
          stock_total: item.stock ?? item.cantidad ?? 0,
          last_sync_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      })
      .filter((u): u is NonNullable<typeof u> => u !== null)

    console.log(`💾 Upserting inventory for ${inventoryUpdates.length} products...`)

    // 6b. Historial de compras: si EVO sube el total de un producto y nosotros no
    // hemos generado piezas ni remanentes de ese producto en la última semana,
    // la subida se registra como compra (entrada de proveedor).
    try {
      const ids = inventoryUpdates.map(u => u.product_id)
      const before = new Map<string, number>()
      for (let i = 0; i < ids.length; i += 200) {
        const { data } = await supabase.from('inventory').select('product_id, stock_total').in('product_id', ids.slice(i, i + 200))
        for (const r of data || []) before.set(r.product_id, Number(r.stock_total) || 0)
      }
      const increased = inventoryUpdates.filter(u => before.has(u.product_id) && Number(u.stock_total) > before.get(u.product_id)!)
      if (increased.length) {
        const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()
        const { data: ours } = await supabase
          .from('product_movements')
          .select('product_id')
          .in('product_id', increased.map(u => u.product_id))
          .in('movement_type', ['corte', 'remanente'])
          .gte('occurred_at', weekAgo)
        const skip = new Set((ours || []).map(o => o.product_id))
        // Tampoco es una compra la chapa que vuelve al stock al deshacer un corte
        const { data: undone } = await supabase
          .from('cut_lines')
          .select('material_used_id')
          .in('material_used_id', increased.map(u => u.product_id))
          .gte('reverted_at', weekAgo)
        for (const u of undone || []) skip.add(u.material_used_id)
        await recordMovements(supabase, increased.filter(u => !skip.has(u.product_id)).map(u => ({
          productId: u.product_id, type: 'compra' as const, units: Number(u.stock_total) - before.get(u.product_id)!,
          source: 'stock_actualizado', sourceRef: payload.id_evento,
        })))
      }
    } catch (e) {
      console.warn('⚠️ No se pudo registrar compras en el historial:', e)
    }

    // 7. Upsert masivo en batches
    if (inventoryUpdates.length > 0) {
      const BATCH_SIZE = 200
      for (let i = 0; i < inventoryUpdates.length; i += BATCH_SIZE) {
        const batch = inventoryUpdates.slice(i, i + BATCH_SIZE)
        const { error: upsertError } = await supabase
          .from('inventory')
          .upsert(batch, { onConflict: 'product_id' })

        if (upsertError) {
          console.error(`   ❌ Error upserting batch:`, upsertError)
          errors.push(`Error upserting inventory batch: ${upsertError.message}`)
        } else {
          console.log(`   ✅ Upserted batch ${Math.floor(i / BATCH_SIZE) + 1}: ${batch.length} items`)
        }
      }
    }

    const elapsed = Date.now() - startTime
    console.log(`\n✅ Processing complete in ${elapsed}ms`)
    console.log(`   Created: ${toCreate.length} products`)
    console.log(`   Updated names: ${toUpdateName.length} products`)
    console.log(`   Updated inventory: ${inventoryUpdates.length} items`)
    console.log(`   Errors: ${errors.length}`)

    // 8. Actualizar evento con resultado
    await supabase
      .from('evo_events')
      .update({
        success: errors.length === 0,
        errors: errors.length > 0 ? errors : null,
        processed_at: new Date().toISOString()
      })
      .eq('id_evento', payload.id_evento)

  } catch (error) {
    console.error('❌ Error in bulk processing:', error)

    // Actualizar evento con error
    try {
      await supabase
        .from('evo_events')
        .update({
          success: false,
          errors: [error instanceof Error ? error.message : 'Unknown error'],
          processed_at: new Date().toISOString()
        })
        .eq('id_evento', payload.id_evento)
    } catch (updateError) {
      console.error('Failed to update event with error:', updateError)
    }
  }
}
