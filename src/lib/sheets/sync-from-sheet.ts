import type { SupabaseClient } from '@supabase/supabase-js'
import { loadSheetsWebhook } from '@/lib/sheets/webhook-config'

/**
 * Hoja Pedidos -> CRM. Para ventas que se cierran FUERA del bot (el duenio
 * las cierra a mano en su WhatsApp personal) pero que si vinieron de un
 * anuncio.
 *
 * Regla del duenio: si el cliente de la hoja ya existe en el CRM (mismo
 * telefono), su pedido se marca Pagado/Enviado y el reconciliador de CAPI
 * manda UNA compra a Meta (con ctwa_clid si el contacto entro por anuncio).
 * Si el cliente NO existe en el CRM, no se atribuye y no se crea nada.
 *
 * Solo mira filas de los ultimos 6 dias: la CAPI rechaza ventas de mas de 7.
 * Es idempotente: una fila ya reflejada (deal Pagado con sold_at cerca de la
 * fecha de la fila y compra ya enviada) se salta.
 */

interface FilaHoja {
  fecha: string // yyyy-mm-dd
  estado: string
  cliente?: string
  telefono?: string
  total?: number | string
  forma_pago?: string
  deal_id?: string
}

const DIA = 86_400_000

export async function syncEnviadosDesdeHoja(
  db: SupabaseClient,
  accountId: string,
): Promise<{ filas: number; actualizados: number; sinCliente: number }> {
  const out = { filas: 0, actualizados: 0, sinCliente: 0 }
  const cfg = await loadSheetsWebhook(db, accountId)
  if (!cfg) return out

  let filas: FilaHoja[] = []
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cfg.token, action: 'listar_enviados', days: 6 }),
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) return out
    const json = (await res.json()) as { ok?: boolean; filas?: FilaHoja[] }
    if (!json.ok || !Array.isArray(json.filas)) return out
    filas = json.filas
  } catch (err) {
    console.error('[sync-hoja] la hoja no contesto:', err)
    return out
  }

  for (const f of filas) {
    const estado = String(f.estado || '').trim()
    const total = Number(String(f.total ?? '').replace(/[^0-9.]/g, '')) || 0
    if (!/^(enviado|entregado)$/i.test(estado) || total <= 0) continue
    const fechaMs = new Date(`${f.fecha}T18:00:00Z`).getTime()
    if (!Number.isFinite(fechaMs) || Date.now() - fechaMs > 6 * DIA) continue
    out.filas++

    try {
      // 1) Deal por id de la hoja, si lo trae.
      type DealRow = {
        id: string
        contact_id: string
        payment_status: string | null
        sold_at: string | null
        capi_sent_at: string | null
      }
      let deal = null as DealRow | null
      const cols = 'id, contact_id, payment_status, sold_at, capi_sent_at'
      if (f.deal_id) {
        const { data } = await db.from('deals').select(cols).eq('id', f.deal_id).maybeSingle()
        deal = data as DealRow | null
      }
      // 2) Si no, el contacto por telefono (ultimos 8 digitos) y su deal mas reciente.
      if (!deal) {
        const d8 = String(f.telefono ?? '').replace(/\D/g, '').slice(-8)
        if (d8.length < 8) { out.sinCliente++; continue }
        const { data: contacto } = await db
          .from('contacts')
          .select('id')
          .eq('account_id', accountId)
          .like('phone', `%${d8}`)
          .limit(1)
          .maybeSingle()
        if (!contacto) { out.sinCliente++; continue } // no esta en el CRM: no se atribuye
        const { data } = await db
          .from('deals')
          .select(cols)
          .eq('contact_id', contacto.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        deal = data as DealRow | null
        if (!deal) { out.sinCliente++; continue }
      }

      // Ya reflejado: Pagado, con fecha cercana a la de la fila y compra enviada.
      const soldMs = deal.sold_at ? new Date(deal.sold_at).getTime() : 0
      const yaReflejado =
        String(deal.payment_status || '').toLowerCase().includes('pagad') &&
        Math.abs(soldMs - fechaMs) < 2 * DIA &&
        !!deal.capi_sent_at
      if (yaReflejado) continue

      const { data: etapas } = await db
        .from('deals')
        .select('pipeline_id')
        .eq('id', deal.id)
        .maybeSingle()
      let enviadoId: string | null = null
      if (etapas?.pipeline_id) {
        const { data: st } = await db
          .from('pipeline_stages')
          .select('id')
          .eq('pipeline_id', etapas.pipeline_id)
          .eq('name', 'Enviado')
          .maybeSingle()
        enviadoId = st?.id ?? null
      }

      const patch: Record<string, unknown> = {
        payment_status: 'Pagado',
        value: total,
        sold_at: new Date(fechaMs).toISOString(),
        // La fila YA esta en la hoja: que el reconciliador no la duplique.
        sheet_pushed_at: new Date().toISOString(),
        // Una compra nueva para Meta.
        capi_sent_at: null,
        capi_status: null,
        capi_attempts: 0,
      }
      if (f.forma_pago) patch.payment_method = f.forma_pago
      if (enviadoId) {
        patch.stage_id = enviadoId
        patch.stage_entered_at = new Date().toISOString()
      }
      await db.from('deals').update(patch).eq('id', deal.id)
      out.actualizados++
      console.log(`[sync-hoja] deal ${deal.id} marcado Pagado desde la hoja (${f.cliente})`)
    } catch (err) {
      console.error('[sync-hoja] fila fallo:', err)
    }
  }
  return out
}
