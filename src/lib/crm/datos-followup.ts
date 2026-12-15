import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendText } from '@/lib/flows/meta-send'

// ============================================================
// Seguimiento de PEDIDO ARMADO SIN DATOS COMPLETOS.
//
// Cliente que ya eligio producto y forma de pago, el bot le pidio
// los datos y se quedo callado. A diferencia de lead-followup (mensaje
// generico, excluye clientes viejos/nuevos), aqui:
//   • SI se incluye a clientes viejos y nuevos.
//   • El mensaje nombra su producto y total, y pide solo lo que falta.
//   • Dos intentos dentro de la ventana de 24h: a las 3-18 h de silencio
//     y a las 18-23.5 h. Marcas: seguimiento-datos-1 / seguimiento-datos-2.
//   • Si el cliente vuelve a escribir, se quitan las marcas.
//   • Solo horario habil (lo valida el llamador) y lo ultimo del chat
//     fue nuestro mensaje.
// ============================================================

const TAG1 = 'seguimiento-datos-1'
const TAG2 = 'seguimiento-datos-2'
const EXCLUDE = ['otro-negocio-seguros', 'seguros', 'fianzas', 'personal', 'persona-clave']
const MAX_PER_RUN = 15

function horas(iso: string | null, now: number): number {
  if (!iso) return Infinity
  const t = new Date(iso).getTime()
  return Number.isNaN(t) ? Infinity : (now - t) / 3_600_000
}

/** Ultima linea del historial de combos si es de los ultimos 3 dias. */
function productoReciente(history: string | null): string | null {
  if (!history) return null
  const lines = history.split('\n').map((l) => l.trim()).filter(Boolean)
  const last = lines[lines.length - 1]
  const m = /^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/.exec(last ?? '')
  if (!m) return null
  const dias = (Date.now() - new Date(m[1] + 'T12:00:00Z').getTime()) / 86_400_000
  if (dias > 3) return null
  return m[2].replace(/\s*\((molido|grano)\)\s*$/i, '').trim()
}

export async function runDatosFaltantesFollowups(
  db: SupabaseClient,
): Promise<{ sent: number; reset: number }> {
  const result = { sent: 0, reset: 0 }
  const now = Date.now()
  try {
    const { data: stages } = await db
      .from('pipeline_stages')
      .select('id')
      .eq('name', 'Negociación')
    const stageIds = (stages ?? []).map((s) => s.id as string)
    if (stageIds.length === 0) return result

    const { data: deals } = await db
      .from('deals')
      .select(
        'account_id, contact_id, value, payment_method, payment_status, grind, address, combo_history, comprobante_recibido_at',
      )
      .in('stage_id', stageIds)
      .eq('payment_status', 'Pendiente')
      .not('contact_id', 'is', null)
      .gt('value', 0)
      .limit(500)

    for (const d of deals ?? []) {
      if (result.sent >= MAX_PER_RUN) break
      if (d.comprobante_recibido_at || !d.payment_method) continue
      const producto = productoReciente(d.combo_history as string | null)
      if (!producto) continue
      const accountId = d.account_id as string
      const cid = d.contact_id as string

      const { data: contact } = await db
        .from('contacts')
        .select('name, email')
        .eq('id', cid)
        .maybeSingle()
      const { data: conv } = await db
        .from('conversations')
        .select('id, last_inbound_at, last_outbound_at, assigned_agent_id, ai_autoreply_disabled')
        .eq('contact_id', cid)
        .order('last_message_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (!conv) continue

      const { data: tags } = await db.from('tags').select('id, name').eq('account_id', accountId)
      const tagId = (n: string) => (tags ?? []).find((t) => t.name === n)?.id as string | undefined
      const excl = (tags ?? []).filter((t) => EXCLUDE.includes(t.name as string)).map((t) => t.id as string)
      if (excl.length > 0) {
        const { data: ex } = await db
          .from('contact_tags')
          .select('contact_id')
          .eq('contact_id', cid)
          .in('tag_id', excl)
          .limit(1)
        if (ex && ex.length > 0) continue
      }

      const lastIn = conv.last_inbound_at as string | null
      const lastOut = conv.last_outbound_at as string | null
      const clienteEscribioUltimo =
        !!lastIn && (!lastOut || new Date(lastIn).getTime() > new Date(lastOut).getTime())

      const t1 = tagId(TAG1)
      const t2 = tagId(TAG2)
      if (clienteEscribioUltimo) {
        // Volvio a escribir: se limpian las marcas para otro ciclo.
        const ids = [t1, t2].filter(Boolean) as string[]
        if (ids.length > 0) {
          const { error } = await db.from('contact_tags').delete().eq('contact_id', cid).in('tag_id', ids)
          if (!error) result.reset++
        }
        continue
      }
      // Si una persona lleva el chat, ella da el seguimiento.
      if (conv.assigned_agent_id) continue

      const h = horas(lastIn, now)
      if (h < 3 || h > 23.5) continue

      const { data: marcas } = await db
        .from('contact_tags')
        .select('tag_id')
        .eq('contact_id', cid)
        .in('tag_id', [t1, t2].filter(Boolean) as string[])
      const tiene1 = !!t1 && (marcas ?? []).some((r) => r.tag_id === t1)
      const tiene2 = !!t2 && (marcas ?? []).some((r) => r.tag_id === t2)
      const intento = !tiene1 ? 1 : !tiene2 && h >= 18 ? 2 : 0
      if (intento === 0) continue
      if (intento === 1 && h >= 18) continue // ya es tarde para el primero

      const nombre = String(contact?.name ?? '').trim().split(/\s+/)[0]
      const saludo = nombre ? `¡Hola ${nombre}! ` : '¡Hola! '
      const total = Number(d.value)
      let text: string
      if (intento === 1) {
        const faltan: string[] = []
        if (!d.address) faltan.push('la dirección de envío')
        else faltan.push(`confirmar el envío a ${String(d.address).slice(0, 70)}`)
        if (!d.grind) faltan.push('si lo prefiere en grano o molido')
        else faltan.push(`que sea ${String(d.grind).toLowerCase()}`)
        const nombreCompleto = String(contact?.name ?? '').trim().split(/\s+/).length >= 2
        if (!nombreCompleto) faltan.push('su nombre y apellido')
        if (!contact?.email) faltan.push('su correo')
        text =
          `${saludo}😊 Su pedido de ${producto} (Q${total}) quedó apartado. ` +
          `Para dejarlo listo solo me falta ${faltan.join(', ')}. ¿Me los confirma?`
      } else {
        text =
          `${saludo}☕ Todavía tengo su ${producto} apartado. ` +
          `Con un "sí" le confirmo el envío y lo dejo listo 🙌`
      }

      const { data: cfg } = await db
        .from('whatsapp_config')
        .select('user_id')
        .eq('account_id', accountId)
        .maybeSingle()
      const ownerUserId = cfg?.user_id as string | undefined
      if (!ownerUserId) continue

      const nombreTag = intento === 1 ? TAG1 : TAG2
      let tid = tagId(nombreTag)
      if (!tid) {
        const { data: created } = await db
          .from('tags')
          .insert({ account_id: accountId, user_id: ownerUserId, name: nombreTag, color: '#f59e0b' })
          .select('id')
          .maybeSingle()
        tid = created?.id as string | undefined
      }
      if (!tid) continue

      try {
        await engineSendText({
          accountId,
          userId: ownerUserId,
          conversationId: conv.id as string,
          contactId: cid,
          text,
          aiGenerated: true,
        })
        await db.from('contact_tags').insert({ contact_id: cid, tag_id: tid })
        // Marca tambien el seguimiento generico para no duplicar mensajes.
        const g = tagId('seguimiento-24h')
        if (g) {
          const { data: yaG } = await db
            .from('contact_tags')
            .select('id')
            .eq('contact_id', cid)
            .eq('tag_id', g)
            .limit(1)
          if (!yaG || yaG.length === 0) {
            await db.from('contact_tags').insert({ contact_id: cid, tag_id: g })
          }
        }
        result.sent++
      } catch (e) {
        console.error('[datos-followup] send failed for', cid, e)
      }
    }
  } catch (err) {
    console.error('[datos-followup] failed:', err)
  }
  return result
}
