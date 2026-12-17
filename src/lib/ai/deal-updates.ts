// ============================================================
// Extract structured lead data from an AI reply and write it to the
// contact's deal card.
//
// The agent is instructed (see DEAL_EXTRACTION_INSTRUCTIONS) to append a
// single invisible marker to its reply whenever it learns a concrete
// fact about the order:
//
//   [[SET: forma_pago=Transferencia; estado_pago=Pagado; molienda=Grano;
//          combo=Bourbon; direccion=3a calle 8-45 zona 3; nit=1234567]]
//
// `extractDealMarkers` pulls that out (returning the cleaned text so the
// marker never reaches the customer) and `applyDealUpdates` writes the
// values onto the most recent deal for the contact. Combos are APPENDED
// to combo_history so we keep the full purchase history over time.
//
// Everything here is best-effort and never throws — a bad marker must
// never break the customer-facing reply or the webhook's 200 to Meta.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'
import { notifyPaymentToConfirm } from '@/lib/notify/payment-alert'
import { syncPaymentTag } from '@/lib/crm/payment-tags'
import { evaluarCierre } from './cerrar-pedido'

/** Instruction block injected into the auto-reply system prompt so the
 *  model knows to emit the marker. Spanish, matching the Kaffeejager
 *  agent's voice. Kept here so the prompt and the parser stay in sync. */
export const DEAL_EXTRACTION_INSTRUCTIONS =
  'EXTRACCION DE DATOS (INVISIBLE): Cuando en la conversacion el cliente indique o tu confirmes cualquiera de estos datos, agrega al FINAL del mensaje UNA sola marca con este formato EXACTO: ' +
  '[[SET: nombre=...; correo=...; forma_pago=...; estado_pago=...; molienda=...; direccion=...; nit=...; notas=...]]. ' +
  'Incluye SOLO las claves que conozcas con certeza y omite las demas. ' +
  'Valores permitidos: forma_pago = Link de pago | Transferencia | Contra entrega; estado_pago = Pendiente | Por confirmar (nunca pongas Pagado; SOLO el equipo lo marca a mano); molienda = Grano | Molido | Mixto (usa Mixto SOLO cuando en un mismo pedido unos productos van en grano y otros molidos); ' +
  'direccion = direccion de entrega exacta; nit = NIT para factura; notas = nota o instruccion especial del pedido: REGALOS (formato: Regalo para [destinatario], de parte de [comprador]) y tambien cualquier restriccion de ENTREGA que el cliente mencione (solo puede recibir cierto dia u horario, indicaciones para el mensajero, un lugar de referencia, etc.) — eso tiene que quedar anotado para que el equipo lo respete al despachar; ' +
  'total = monto TOTAL de la venta en quetzales, SOLO EL NUMERO (ej. total=390). Incluye total UNICAMENTE cuando el cliente YA CONFIRMO la compra (acepto pedido y precio); si aun no confirma, NO pongas total. Si el cliente hace OTRA compra despues de una anterior (aunque sea seguido), tratala como VENTA NUEVA: incluye total con el monto de la nueva compra. El sistema reinicia solo el estado de pago a Pendiente para que se confirme el pago de nuevo. Si el cliente solo MODIFICA o REAFIRMA el MISMO pedido (corrige la molienda, aclara un producto, repite lo ya pedido) NO es venta nueva: reenvia la marca CARRITO corregida pero NO incluyas total; el sistema actualiza el pedido en vez de duplicarlo. ' +
  'forma_pago y estado_pago reflejan SIEMPRE la realidad MAS RECIENTE: si el cliente CAMBIA de metodo (dijo Link pero paga por Transferencia, o al reves), actualiza forma_pago al metodo REAL usado. Si el cliente dice que YA PAGO o envia un comprobante/captura de pago (transferencia, deposito, boleta), pon estado_pago=Por confirmar (NUNCA Pagado: un humano confirma el pago manualmente) y forma_pago segun ese comprobante. En pedidos CONTRA ENTREGA no hay comprobante: cuando el cliente confirma la compra (envias total y forma_pago=Contra entrega) el sistema lo manda solo a la cola de confirmacion para que el equipo lo prepare. ' +
  'nombre = nombre y apellido REAL del cliente, tal como el lo escribio. En cuanto te lo diga, incluyelo. ' +
  'correo = correo electronico del cliente, tal cual lo escribio. En cuanto te lo diga, incluyelo. ' +
  'REGLA DEL NOMBRE: NO puedes cerrar un pedido sin el nombre del cliente. Si vas a confirmar la compra y todavia no sabes como se llama, PIDESELO en esa misma linea ' +
  '(ej. "Perfecto 😊 ¿A nombre de quien preparo el pedido?") y no mandes total hasta tenerlo. El nombre del perfil de WhatsApp NO cuenta como nombre confirmado. ' +
  'REGLA DEL ENVIO (critica): los precios del catalogo son SIN ENVIO. TODO pedido paga Q45 de envio, uno solo por pedido. El total que le das al cliente y el que mandas en total= ' +
  'SIEMPRE es precio del cafe + Q45. Ejemplos: Africa Mia con cafetera italiana Q545 -> total=590. Africa Mia sola Q400 -> total=445. Mitico Coban Q345 -> total=390. Una bolsa de Q120 -> total=165. ' +
  'Nunca des como total el precio pelado del catalogo: si el numero que ibas a decir aparece tal cual en el catalogo, te falto sumar el envio. ' +
  'Esta marca es INVISIBLE para el cliente; el sistema la guarda en su ficha automaticamente. Nunca la expliques, la muestres ni la menciones. ' +
  'CARRITO (INVISIBLE, OBLIGATORIA SIEMPRE QUE HAYA PEDIDO EN CURSO): agrega ademas esta segunda marca al final, y es la UNICA fuente del pedido: el sistema ya no lee ningun campo combo=, lee esta marca. ' +
  '[[CARRITO: cantidad producto accesorio; cantidad producto accesorio]]. ' +
  'Escribe el pedido COMPLETO cada vez, NO solo lo que acaba de cambiar. Si el cliente ya tenia un Intensa Dulzura con prensa y ahora agrega un Maracaturra, la marca es [[CARRITO: 1 Intensa Dulzura con prensa francesa; 1 Maracaturra]]. ' +
  'Separa cada producto con punto y coma. El accesorio de un COMBO va pegado al combo que lo lleva ("con prensa francesa" o "con cafetera italiana"); un combo que va solo no lleva nada. ' +
  'ACCESORIO SUELTO (prensa o cafetera comprada APARTE, junto a bolsas sueltas, sin ir dentro de un combo): agregala como un producto mas de la lista, sola, sin numero de bolsas delante. Ejemplo: 1 Pacamara, 2 Bourbon y una cafetera italiana sueltos -> [[CARRITO: 1 Pacamara; 2 Bourbon; cafetera italiana]]. Sin esta linea el sistema no cobra el accesorio y el pedido sale incompleto: paso de verdad el 1 de septiembre. ' +
  'COMBOS, CONTENIDO FIJO: cada combo trae SIEMPRE las mismas variedades (Colosos de America = Pacamara+Maracaturra+Maragogipe; Intensa Dulzura = Pacamara+Catuai+Anaerobico; Mitico Coban = Bourbon+Catuai+Caturra Roja; Africa Mia = Gesha+Kenia SL28; Procesos Secretos = Anaerobico+Peaberry). Cuando el cliente pide un combo TAL CUAL, NUNCA anotes esas variedades como productos aparte en la marca CARRITO (eso duplica el pedido y lo cobra de mas): el combo va como UN solo producto de la lista, por su nombre. PEDIDO PERSONALIZADO (SI SE PUEDE, nunca le digas al cliente que no): el cliente puede armar lo que quiera con bolsas sueltas a su precio (Q120; Gesha y Kenia SL28 Q200) y agregar prensa francesa o cafetera italiana si quiere. Si pide un combo CON CAMBIOS (ej. \"quiteme el Pacamara y pongame otro Maracaturra\"), ya NO es ese combo: en la marca CARRITO va cada bolsa como producto suelto y el accesorio como ACCESORIO SUELTO, y se cobra como bolsas sueltas. Ej.: [[CARRITO: 2 Maracaturra; 1 Maragogipe; prensa francesa]]. Al cliente contestale CORTO, sin explicarle que ya no es combo y sin ofrecerle el combo original: \"¡Claro que sí! 😊 Le quedaría: Maragogipe + Catuai + Anaerobico = Q360 + Q45 envío = Q405 total\". Todo pedido armado por el cliente tambien va en caja de regalo. MOLIENDA POR BOLSA: si las bolsas sueltas no van todas igual (molienda=Mixto), pon la molienda entre parentesis PEGADA a cada bolsa en la marca CARRITO: [[CARRITO: 1 Maragogipe (molido); 1 Catuai (grano); 1 Anaerobico (grano)]]. Asi la tostaduria sabe que bolsa va molida. Si dentro de un combo cada bolsa lleva una molienda distinta (ahi es cuando usas molienda=Mixto), acláralo entre parentesis PEGADO al nombre del combo, en la MISMA marca CARRITO: [[CARRITO: 1 Colosos de America (Pacamara grano, Maracaturra grano, Maragogipe molido)]]. Esa aclaracion se guarda tal cual para que el equipo sepa que empacar; no la repartas en productos sueltos. ' +
  'Si el cliente se queda sin pedido, escribe [[CARRITO: vacio]]. ' +
  'El sistema calcula el TOTAL a partir de ESTA marca: si le falta un producto o un accesorio suelto, al cliente se le cobra de menos y la tostaduria le manda un pedido incompleto. Es invisible: nunca la expliques ni la menciones.'

const MARKER = /\[\[\s*SET\s*:\s*([^\]]*?)\s*\]\]/gi

/** Rellenos que el sistema pone solo y que NO son el nombre de nadie. */
const NOMBRES_DE_RELLENO = ['lead whatsapp', 'cliente', 'sin nombre', 'contacto', '.', '..', '...']

/** Texto comparable: sin acentos, sin mayusculas, sin espacios de sobra. */
function normalizar(texto: string): string {
  return (texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Combina una linea nueva de combo (`[fecha] combo`) con el historial ya
 * guardado.
 *
 *   - Historial vacio -> la linea nueva, sola.
 *   - La linea ya esta tal cual -> no se toca nada.
 *   - `esPedidoNuevo` -> RECOMPRA genuina: se conserva todo y se agrega la
 *     linea nueva.
 *   - si no -> MISMO pedido en curso (el cliente corrigio la molienda,
 *     cambio de cafe o reafirmo): se REEMPLAZA la ULTIMA linea (la del
 *     pedido en curso) por la nueva, sea cual sea la fecha de esa ultima
 *     linea.
 *
 * Antes se reemplazaba solo la linea de HOY: si la aclaracion llegaba al
 * dia siguiente (cruzo medianoche) la linea de ayer se quedaba intacta y
 * se sumaba una nueva, y el mismo pedido aparecia dos veces en "Pedidos"
 * — le paso a Geronimo Ramirez C. el 2-3 sept (confirmo el pedido a las
 * 18:23 y aclaro la molienda a las 21:46 del dia siguiente). La linea que
 * importa es la ULTIMA, sea cual sea su fecha: es la misma que lee
 * `ultimoCombo` para decidir si esto es una compra nueva.
 */
export function combinarComboHistory(
  prev: string | null | undefined,
  line: string,
  esPedidoNuevo: boolean,
): string {
  if (!prev || !prev.trim()) return line
  if (prev.includes(line)) return prev
  if (esPedidoNuevo) return `${prev}\n${line}`
  const lineas = prev.split('\n').filter((l) => l.trim())
  lineas.pop()
  return [...lineas, line].join('\n')
}

/** Ultima linea del historial de combos, sin la fecha de adelante. */
function ultimoCombo(historial: string | null | undefined): string {
  const linea =
    String(historial ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .pop() ?? ''
  return linea.replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
}

/** ¿Sirve este nombre para rotular una guia de envio? */
function esNombreUsable(nombre: string, telefono: string): boolean {
  const n = (nombre || '').trim()
  if (n.length < 3) return false
  if (n === telefono) return false
  if (NOMBRES_DE_RELLENO.includes(n.toLowerCase())) return false
  // Puro numero (el telefono con o sin formato) no es un nombre.
  if (!/[a-zá-úñ]{3}/i.test(n)) return false
  return true
}

export interface DealUpdates {
  /** Nombre real del cliente, dicho por el en el chat. */
  nombre?: string
  /** Correo del cliente -> contacts.email (antes se pedia y se perdia). */
  email?: string
  payment_method?: string
  payment_status?: string
  grind?: string
  address?: string
  nit?: string
  /** Combo mentioned in this message — appended to combo_history. */
  combo?: string
  /** Total sale amount (Q); written to deal.value on confirmation. */
  total?: string
  /** Free-form order note (e.g. gift recipient) -> deal.notes. */
  notes?: string
}

export interface ExtractedDealData {
  /** Reply text with all [[SET:...]] markers removed. */
  cleanText: string
  /** Parsed field updates (empty object when nothing was found). */
  updates: DealUpdates
}

function mapPaymentMethod(v: string): string {
  const s = v.toLowerCase()
  if (s.includes('transfer')) return 'Transferencia'
  if (s.includes('link')) return 'Link de pago'
  if (s.includes('contra')) return 'Contra entrega'
  return v.trim()
}
function mapPaymentStatus(v: string): string {
  const s = v.toLowerCase()
  if (s.includes('confirm')) return 'Por confirmar'
  if (s.includes('pagad')) return 'Pagado'
  if (s.includes('pendiente')) return 'Pendiente'
  return v.trim()
}
function mapGrind(v: string): string {
  const s = v.toLowerCase()
  if (s.includes('mixt')) return 'Mixto'
  if (s.includes('molid')) return 'Molido'
  if (s.includes('grano')) return 'Grano'
  return v.trim()
}

/** Pull `[[SET: k=v; ...]]` markers from a reply and parse them. */
export function extractDealMarkers(text: string): ExtractedDealData {
  const updates: DealUpdates = {}
  let m: RegExpExecArray | null
  MARKER.lastIndex = 0
  while ((m = MARKER.exec(text)) !== null) {
    for (const pair of m[1].split(';')) {
      const eq = pair.indexOf('=')
      if (eq === -1) continue
      const key = pair.slice(0, eq).trim().toLowerCase()
      const val = pair.slice(eq + 1).trim()
      if (!val) continue
      switch (key) {
        case 'nombre':
          updates.nombre = val
          break
        case 'correo':
        case 'email':
          if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) updates.email = val.toLowerCase()
          break
        case 'forma_pago':
          updates.payment_method = mapPaymentMethod(val)
          break
        case 'estado_pago':
          updates.payment_status = mapPaymentStatus(val)
          break
        case 'molienda':
          updates.grind = mapGrind(val)
          break
        case 'combo':
          updates.combo = val
          break
        case 'total':
          updates.total = val
          break
        case 'direccion':
          updates.address = val
          break
        case 'nit':
          updates.nit = val
          break
        case 'notas':
          updates.notes = val
          break
        default:
          break
      }
    }
  }
  const cleanText = text
    .replace(MARKER, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { cleanText, updates }
}

/**
 * Write parsed updates onto the contact's most recent deal. Combos are
 * appended to combo_history (dated) instead of overwriting so the full
 * purchase history is preserved. Best-effort; swallows all errors.
 */
export async function applyDealUpdates(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; soloConComprobante?: boolean },
  updates: DealUpdates,
): Promise<void> {
  try {
    const { accountId, contactId } = args
    const hasField =
      updates.payment_method ||
      updates.payment_status ||
      updates.grind ||
      updates.address ||
      updates.nit ||
      updates.notes ||
      updates.combo ||
      updates.total ||
      updates.nombre ||
      updates.email
    if (!hasField) return

    // --- CORREO DEL CLIENTE ----------------------------------------
    // El bot lo pedia pero no tenia donde guardarlo: se perdia. Va al
    // contacto (tambien mejora el match de Meta CAPI).
    if (updates.email) {
      try {
        await db
          .from('contacts')
          .update({ email: updates.email, updated_at: new Date().toISOString() })
          .eq('id', contactId)
      } catch (e) {
        console.error('[deal-updates] no se pudo guardar el correo:', e)
      }
    }

    // --- NOMBRE DEL CLIENTE ---------------------------------------
    // Cuando el cliente dice como se llama hay que guardarlo en su ficha;
    // antes se perdia y habia que escribirlo a mano.
    //
    // OJO con dos cosas distintas:
    //  • Para ESCRIBIR respetamos el mismo candado del webhook: si el
    //    equipo ya renombro la tarjeta a mano, ese nombre manda.
    //  • Para el CANDADO de la cola de confirmacion basta con que haya un
    //    nombre utilizable para la guia de envio. El nombre del perfil de
    //    WhatsApp SI sirve; lo que no sirve es un vacio, el propio numero
    //    o un relleno tipo "Lead WhatsApp".
    let nombreUtilizable = ''
    let telefonoContacto = ''
    try {
      const { data: cont } = await db
        .from('contacts')
        .select('name, phone, wa_profile_name')
        .eq('id', contactId)
        .maybeSingle()
      const actual = String(cont?.name ?? '').trim()
      const perfil = String(cont?.wa_profile_name ?? '').trim()
      const telefono = String(cont?.phone ?? '').trim()
      telefonoContacto = telefono

      if (updates.nombre) {
        const editadoAMano = !!actual && actual !== perfil && actual !== telefono
        const limpio = updates.nombre.trim().slice(0, 80)
        if (limpio && !editadoAMano && limpio !== actual) {
          await db
            .from('contacts')
            .update({ name: limpio, updated_at: new Date().toISOString() })
            .eq('id', contactId)
          nombreUtilizable = limpio
        }
      }
      if (!nombreUtilizable) nombreUtilizable = esNombreUsable(actual, telefono) ? actual : ''
    } catch (e) {
      console.error('[deal-updates] no se pudo guardar el nombre:', e)
      // Ante la duda no bloqueamos la venta.
      nombreUtilizable = 'desconocido'
    }

    // Most recent deal for this contact in the account — that's the one
    // the current conversation is about.
    const { data: deal } = await db
      .from('deals')
      .select(
        'id, combo_history, sold_at, created_at, payment_status, payment_method, stage_id, pipeline_id, confirm_requested_at, comprobante_recibido_at, value, address, grind',
      )
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (!deal) return

    const patch: Record<string, string | null> = {}
    if (updates.payment_method) patch.payment_method = updates.payment_method
    if (updates.payment_status) patch.payment_status = updates.payment_status
    if (updates.grind) patch.grind = updates.grind
    if (updates.address) patch.address = updates.address
    if (updates.nit) patch.nit = updates.nit
    if (updates.notes) patch.notes = updates.notes

    // El titulo de la tarjeta y el nombre del contacto tienen que decir
    // lo mismo: con uno se rotula la guia de Cargo Expreso y el otro es
    // el que ve el equipo en el tablero. Verlos distintos ya causo
    // confusion (tarjeta "Marisol" con contacto "Geogina").
    if (nombreUtilizable && nombreUtilizable !== 'desconocido') {
      patch.title = nombreUtilizable
    }

    // -- ¿ES UN PEDIDO NUEVO O EL MISMO DE SIEMPRE? -----------------------
    // Antes bastaba con que el pedido anterior estuviera Pagado y que el bot
    // reenviara un total. Eso es falso: un cliente que ya pago y despues
    // pregunta por la factura hace que el bot repita producto y total, y el
    // sistema lo tomaba como compra nueva. Le paso a Juan Carlos Gomez el
    // 24-08: quedo con dos lineas de Africa Mia habiendo comprado una vez.
    //
    // Un pedido nuevo tiene algo distinto: otro producto u otro monto. Si
    // producto y monto son los mismos que ya estan guardados, es el mismo
    // pedido y no se toca nada.
    const yaPagado = (
      (deal as { payment_status?: string | null }).payment_status || ''
    )
      .toLowerCase()
      .includes('pagad')
    const comboGuardado = ultimoCombo(
      (deal as { combo_history?: string | null }).combo_history,
    )
    const totalGuardado = parseFloat(
      String((deal as { value?: string | number | null }).value ?? '').replace(
        /[^0-9.]/g,
        '',
      ),
    )
    const totalEntrante = parseFloat(
      String(updates.total ?? '').replace(/[^0-9.]/g, ''),
    )
    const cambioElProducto =
      !!updates.combo &&
      !!comboGuardado &&
      normalizar(updates.combo) !== normalizar(comboGuardado)
    const cambioElTotal =
      Number.isFinite(totalEntrante) &&
      Number.isFinite(totalGuardado) &&
      Math.abs(totalEntrante - totalGuardado) >= 0.01
    // Venta pagada de hace mas de 7 dias + el bot manda un total (solo lo hace
    // cuando el cliente confirma una compra): es una compra NUEVA aunque
    // producto y monto sean identicos. Yuri Cardona (20-10) repitio sus 4
    // Pacamara (Q525, igual a agosto) y el deal siguio "Pagado" con la guia vieja.
    const baseVenta =
      (deal as { sold_at?: string | null }).sold_at ||
      (deal as { created_at?: string | null }).created_at
    const edadVentaDias = baseVenta
      ? (Date.now() - new Date(baseVenta).getTime()) / 86_400_000
      : 999
    const ventaVieja = yaPagado && edadVentaDias > 7
    const esPedidoNuevo =
      yaPagado &&
      (cambioElProducto ||
        cambioElTotal ||
        (ventaVieja && Number.isFinite(totalEntrante) && totalEntrante > 0))
    if (yaPagado && !esPedidoNuevo && (updates.total || updates.combo)) {
      console.log(
        `[deal-updates] deal ${(deal as { id: string }).id}: mismo producto y mismo total que el pedido pagado, no es compra nueva`,
      )
    }

    if (updates.total) {
      const amount = parseFloat(String(updates.total).replace(/[^0-9.]/g, ''))
      if (Number.isFinite(amount) && amount > 0) {
        // Se guarda el total tal como lo dijo el bot (sin candado desde el
        // 24-09, ver auto-reply.ts). Si hay marca CARRITO, auto-reply lo
        // sincroniza despues con el total calculado del carrito.
        patch.value = String(amount)
        const prevSold = (deal as { sold_at?: string | null }).sold_at
        if (esPedidoNuevo) {
          // Compra nueva de verdad (cambio el producto o el monto): se
          // reinicia el ciclo de pago para que se vuelva a confirmar y se
          // sella una fecha de venta fresca, salvo que el bot ya haya
          // reportado un estado mas nuevo en este mismo mensaje.
          if (!updates.payment_status) patch.payment_status = 'Pendiente'
          patch.sold_at = new Date().toISOString()
          // Pedido NUEVO: se borra la marca del anterior para que este si
          // pueda avisar cuando le toque entrar a la cola.
          patch.confirm_requested_at = null
          patch.comprobante_recibido_at = null
          // La guia vieja era de la compra anterior.
          patch.tracking_number = null
          patch.tracking_notified_at = null
          patch.sheet_pushed_at = null
        } else if (!prevSold) {
          patch.sold_at = new Date().toISOString()
        }
      }
    }

    // Producto distinto sobre un deal ya Pagado SIN total en este mensaje:
    // tambien es compra nueva. Carmelo Mayen (19-10): el bot anoto "Colosos"
    // sobre su Mitico de julio sin mandar total; cuando llego el total era
    // Q390, igual al viejo, y el estado se quedo "Pagado" — nunca entro a
    // Confirmar pagos ni a la hoja. Se compara el nombre base (sin "(molido)").
    if (yaPagado && updates.combo && !updates.total && comboGuardado) {
      const base = (t: string) => normalizar(t).replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
      const a1 = base(updates.combo)
      const b1 = base(comboGuardado)
      if (a1 && b1 && !a1.includes(b1) && !b1.includes(a1)) {
        if (!updates.payment_status) patch.payment_status = 'Pendiente'
        patch.sold_at = new Date().toISOString()
        patch.confirm_requested_at = null
        patch.comprobante_recibido_at = null
        patch.tracking_number = null
        patch.tracking_notified_at = null
        patch.sheet_pushed_at = null
      }
    }

    if (updates.combo) {
      const date = new Date().toISOString().slice(0, 10)
      const line = `[${date}] ${updates.combo}`
      const prev = (deal as { combo_history?: string | null }).combo_history
      patch.combo_history = combinarComboHistory(prev, line, esPedidoNuevo)
    }

    // Contra-entrega orders never produce a payment receipt, so they'd
    // never reach the "Por confirmar" review queue the way card/transfer
    // orders do (which land there when the customer sends a receipt). When
    // the customer confirms a cash-on-delivery order (total + forma_pago=
    // Contra entrega), route it into the same queue so the owner gets the
    // alert and reads it as an order to prepare. Only when the model
    // didn't already set an explicit status this turn.
    const effectiveMethod =
      updates.payment_method ||
      (deal as { payment_method?: string | null }).payment_method ||
      ''
    const declaredStatus = (updates.payment_status || '').toLowerCase()
    // Solo si el total ya se habia cotizado en un turno anterior: si la
    // cotizacion es de ESTE turno, el cliente aun no confirma (p.ej. cliente
    // importado que ya traia Contra entrega en la ficha).
    const totalYaCotizado = (Number((deal as { value?: number | string | null }).value) || 0) > 0
    if (
      updates.total &&
      totalYaCotizado &&
      /contra\s*entrega/i.test(effectiveMethod) &&
      !declaredStatus.includes('pagad') &&
      !declaredStatus.includes('confirmar')
    ) {
      // Antes solo entraba cuando el modelo NO mandaba estado. Pero el bot
      // suele mandar estado_pago=Pendiente al confirmar un contra entrega, y
      // eso dejaba el pedido fuera de la cola: el equipo nunca lo veía. Un
      // contra entrega CONFIRMADO (con total) siempre va a "Por confirmar",
      // salvo que ya venga como Pagado o Por confirmar.
      patch.payment_status = 'Por confirmar'
    }
    // --- CIERRE AUTOMATICO DEL PEDIDO ---
    //
    // El bot manda el resumen final ("¿Esta todo correcto?") y antes se
    // quedaba esperando un "si" que el cliente casi nunca escribe: ya dio
    // todos los datos y da la compra por hecha. El pedido se quedaba en
    // Negociacion, sin total y sin que nadie lo prepare. Le paso a Davies
    // Guit el 31-08.
    //
    // Ahora, si estan TODOS los datos, el pedido entra solo a la cola.
    // Tres candados para no cerrar de mas:
    //   1. Solo si en ESTE mensaje el bot reporto algo del pedido. Un
    //      "hola" de un cliente viejo no revive su pedido de hace meses.
    //   2. Solo si el pedido no esta ya en la cola o pagado.
    //   3. Solo con todos los datos; si falta uno, no cierra y queda el
    //      log diciendo cual (`cerrar-pedido.ts`).
    const hayMovimientoDePedido = !!(
      updates.combo ||
      updates.total ||
      updates.payment_method ||
      updates.payment_status ||
      updates.grind ||
      updates.address
    )
    const estadoActual = (
      (deal as { payment_status?: string | null }).payment_status || ''
    ).toLowerCase()
    const yaEnCola =
      estadoActual.includes('confirmar') || estadoActual.includes('pagad')
    const yaVaACerrar = String(patch.payment_status ?? '')
      .toLowerCase()
      .includes('confirmar')

    if (hayMovimientoDePedido && totalYaCotizado && !yaEnCola && !yaVaACerrar) {
      const cierre = evaluarCierre({
        nombre: nombreUtilizable,
        combo: updates.combo ?? comboGuardado,
        molienda:
          patch.grind ?? (deal as { grind?: string | null }).grind ?? null,
        formaPago: effectiveMethod,
        direccion:
          patch.address ?? (deal as { address?: string | null }).address ?? null,
        telefono: telefonoContacto,
        total:
          Number(patch.value ?? (deal as { value?: number | null }).value) || 0,
      })
      if (cierre.cerrar) {
        if (cierre.total) patch.value = String(cierre.total)
        patch.payment_status = 'Por confirmar'
        console.log(
          `[deal-updates] deal ${(deal as { id: string }).id}: cierre automatico, entra a Confirmar pagos`,
        )
      } else {
        console.log(
          `[deal-updates] deal ${(deal as { id: string }).id}: todavia no se cierra, falta: ${cierre.faltan.join(', ')}`,
        )
      }
    }

    // CANDADO: transferencia o link de pago NO pasan a "Por confirmar" hasta
    // que llegue el comprobante. Isabel de Lazo (06-10) dio todos sus datos,
    // el cierre automatico la mando a la cola y ella nunca habia pagado. Solo
    // el webhook del comprobante, la foto del comprobante y el contra entrega
    // entran a la cola; el texto del bot no (soloConComprobante).
    // Si el comprobante ya llego antes (Ruth Rodas 24-11: pago el voucher y
    // despues dio los datos), el candado no aplica: `comprobante_recibido_at`.
    const comprobanteYaLlego = !!(deal as { comprobante_recibido_at?: string | null }).comprobante_recibido_at
    if (
      args.soloConComprobante &&
      !comprobanteYaLlego &&
      patch.payment_status === 'Por confirmar' &&
      !/contra\s*entrega/i.test(effectiveMethod)
    ) {
      if (estadoActual.includes('confirmar') || estadoActual.includes('pagad')) {
        delete patch.payment_status
      } else {
        patch.payment_status = 'Pendiente'
      }
      console.warn(
        `[deal-updates] deal ${(deal as { id: string }).id}: ${effectiveMethod || 'sin forma de pago'} sin comprobante, se queda en Pendiente`,
      )
    }

    // CANDADO: sin nombre del cliente el pedido NO entra a la cola de
    // confirmacion. Sin nombre no se puede rotular la guia de Cargo
    // Expreso y el equipo terminaba persiguiendo el dato despues de que
    // el pedido ya estaba "listo". Se queda en Pendiente; el bot tiene
    // instruccion de pedir el nombre antes de cerrar (REGLA DEL NOMBRE).
    if (patch.payment_status === 'Por confirmar' && !nombreUtilizable) {
      console.warn(
        `[deal-updates] deal ${deal.id}: sin nombre de cliente, se queda en Pendiente en vez de entrar a Confirmar pagos`,
      )
      patch.payment_status = 'Pendiente'
    }

    // CANDADO: sin producto, forma de pago y direccion el pedido NO entra a
    // la cola. El 28-09 Patty solo dijo "molido" y el pedido paso a Pedidos
    // Confirmados sin nombre completo, direccion ni forma de pago.
    if (patch.payment_status === 'Por confirmar') {
      const falta: string[] = []
      if (!(patch.combo_history ?? (deal as { combo_history?: string | null }).combo_history))
        falta.push('producto')
      if (!effectiveMethod) falta.push('forma de pago')
      if (!(patch.address ?? (deal as { address?: string | null }).address)) falta.push('direccion')
      if (falta.length > 0) {
        console.warn(
          `[deal-updates] deal ${deal.id}: falta ${falta.join(', ')}; se queda en Pendiente en vez de entrar a Confirmar pagos`,
        )
        patch.payment_status = 'Pendiente'
      }
    }

    // Never drag an already-PAID order back into the confirmation queue
    // unless this same message carries a NEW confirmed total (a genuinely
    // new purchase). A late "ya pagué", a re-sent receipt, or a delivery
    // question on a paid order must not restart the payment cycle — that
    // was the Rocío / Dr. Jovito duplicate-confirmation bug.
    const paidAlready = (
      (deal as { payment_status?: string | null }).payment_status || ''
    )
      .toLowerCase()
      .includes('pagad')
    if (
      paidAlready &&
      !updates.total &&
      (patch.payment_status === 'Por confirmar' ||
        patch.payment_status === 'Pendiente')
    ) {
      delete patch.payment_status
    }

    // --- Auto-mover la tarjeta en el pipeline según la señal del bot ---
    // El bot maneja el tablero solo; el dueño solo confirma el pago.
    //   • El cliente muestra intención de compra (el bot menciona un
    //     producto → `combo`) y está en "Nuevos Leads" o "Ganados"
    //     (cliente viejo re-interesado) → pasa a "Negociación" para
    //     tenerlo visible y empujar la venta.
    //   • Llega comprobante de pago / se confirma contra-entrega
    //     (payment_status → "Por confirmar") → pasa a "Pedidos
    //     Confirmados" (y ya estaba entrando a la cola Confirmar pagos).
    // Nunca se mueve hacia atrás una tarjeta ya Enviada/en Pedidos.
    try {
      const pipelineId = (deal as { pipeline_id?: string | null }).pipeline_id
      const curStage = (deal as { stage_id?: string | null }).stage_id
      if (pipelineId) {
        const { data: stages } = await db
          .from('pipeline_stages')
          .select('id, name')
          .eq('pipeline_id', pipelineId)
        const byName: Record<string, string> = {}
        for (const s of stages ?? []) byName[s.name as string] = s.id as string
        const nuevos = byName['Nuevos Leads']
        const negociacion = byName['Negociación']
        const pedidos = byName['Pedidos Confirmados']
        const enviado = byName['Enviado']
        const ganados = byName['Ganados']

        let targetStage: string | undefined
        if (
          patch.payment_status === 'Por confirmar' &&
          pedidos &&
          curStage !== pedidos &&
          curStage !== enviado
        ) {
          // Comprobante / contra-entrega confirmada → Pedidos Confirmados.
          targetStage = pedidos
        } else if (
          updates.combo &&
          negociacion &&
          (curStage === nuevos || curStage === ganados)
        ) {
          // Interés de compra → Negociación (nuevo lead o cliente viejo
          // que vuelve a interesarse).
          targetStage = negociacion
        }
        if (targetStage && targetStage !== curStage) {
          patch.stage_id = targetStage
          patch.stage_entered_at = new Date().toISOString()
        }
      }
    } catch (err) {
      console.error('[ai deal-updates] auto stage move failed:', err)
    }

    if (Object.keys(patch).length === 0) return
    await db.from('deals').update(patch).eq('id', (deal as { id: string }).id)

    // Aviso al duenio cuando el pedido entra a "Confirmar pagos".
    //
    // Antes se comparaba contra `deal.payment_status`, que es una FOTO leida al
    // inicio de esta funcion. Si dos caminos corren para el mismo mensaje (pasa
    // con las imagenes: las atiende image-reply y si la llamada de vision falla
    // cae al camino de texto), los dos leen la misma foto vieja y los dos
    // avisan. Le paso a Luis Lopez Bonilla el 25-08.
    //
    // Ahora el aviso se RECLAMA en la base: gana quien logre poner la marca
    // estando en null. El segundo no recibe fila y se calla. Mismo patron que
    // claim_ai_reply_slot.
    if (patch.payment_status === 'Por confirmar') {
      const { data: reclamado } = await db
        .from('deals')
        .update({ confirm_requested_at: new Date().toISOString() })
        .eq('id', (deal as { id: string }).id)
        .is('confirm_requested_at', null)
        .select('id')
        .maybeSingle()

      if (reclamado) {
        void notifyPaymentToConfirm(db, {
          accountId,
          contactId,
          value: patch.value ?? updates.total ?? null,
          paymentMethod: effectiveMethod || null,
        })
      } else {
        console.log(
          `[deal-updates] deal ${(deal as { id: string }).id}: ya estaba en la cola de confirmacion, no se repite el aviso`,
        )
      }
    }

    // Keep the filterable "Pago: …" tag in sync with the new status.
    if (patch.payment_status) {
      void syncPaymentTag(db, {
        accountId,
        contactId,
        paymentStatus: patch.payment_status,
      })
    }
  } catch (err) {
    console.error('[ai deal-updates] applyDealUpdates failed:', err)
  }
}
