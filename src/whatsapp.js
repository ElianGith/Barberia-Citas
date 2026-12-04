// Capa de WhatsApp con proveedor intercambiable (WHATSAPP_PROVIDER):
//  - mock:      no envía nada; los mensajes se ven en /simulador. Imita las reglas de Meta
//               (ventana de 24 h y cobro de plantillas) para poder probar el ahorro.
//  - evolution: Evolution API autoalojada (gratis, NO oficial: riesgo de bloqueo del número)
//  - meta:      WhatsApp Cloud API oficial (botones reales y plantillas)
//
// Reglas de Meta que se respetan aquí:
//  · Mensajes libres (texto, botones, enlaces) SOLO si el cliente escribió en las últimas 24 h.
//  · Fuera de esa ventana solo se pueden mandar plantillas aprobadas, y esas se cobran.
//  · Dentro de la ventana, todo es gratis (incluidas las plantillas de utilidad).
import { config } from './config.js';
import { run, get } from './db.js';

const { provider, meta, evolution } = config.whatsapp;
const WINDOW_MS = 24 * 3_600_000;
const usesWindow = provider !== 'evolution';

function log(direction, phone, payload, { billable = 0, ok = 1 } = {}) {
  run('INSERT INTO messages (direction, phone, payload, created_at, billable, ok) VALUES (?, ?, ?, ?, ?, ?)',
    direction, phone, JSON.stringify(payload), Date.now(), billable, ok);
}

/** Registra un mensaje entrante y abre (o renueva) la ventana gratuita de 24 h. */
export function logInbound(phone, payload) {
  log('in', phone, payload);
  run('UPDATE clients SET last_inbound_at = ? WHERE phone = ?', Date.now(), phone);
}

/** Momento en que se cierra la ventana gratuita del cliente (0 si no hay ventana). */
export function windowEndsAt(phone) {
  const c = phone ? get('SELECT last_inbound_at FROM clients WHERE phone = ?', phone) : null;
  return c?.last_inbound_at ? c.last_inbound_at + WINDOW_MS : 0;
}

/** ¿Se le puede escribir gratis ahora? (con Evolution siempre sí) */
export const canMessageFree = (phone, now = Date.now()) => !usesWindow || now < windowEndsAt(phone) - 60_000;

function saveMenu(phone, options) {
  run(`INSERT INTO menus (phone, options, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(phone) DO UPDATE SET options = excluded.options, updated_at = excluded.updated_at`,
    phone, JSON.stringify(options.map((o) => o.id)), Date.now());
}

/** Traduce "1", "2"... al id de la opción del último menú enviado (válido 3 días). */
export function resolveMenuReply(phone, text) {
  const n = Number(String(text).trim().replace(/[^\d]/g, ''));
  if (!n || String(text).trim().length > 3) return null;
  const row = get('SELECT options, updated_at FROM menus WHERE phone = ?', phone);
  if (!row || Date.now() - row.updated_at > 3 * 86_400_000) return null;
  return JSON.parse(row.options)[n - 1] || null;
}

const numbered = (body, options) =>
  `${body}\n\n${options.map((o, i) => `*${i + 1}* · ${o.title}`).join('\n')}\n\n_Responde con el número de la opción._`;

// ---------- Transportes ----------

async function metaCall(to, body) {
  const res = await fetch(`https://graph.facebook.com/${meta.apiVersion}/${meta.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${meta.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('[WhatsApp Meta] error', res.status, JSON.stringify(data.error || data));
    return { ok: false, reason: data.error?.message || `HTTP ${res.status}` };
  }
  return { ok: true };
}

async function evolutionText(to, text) {
  const res = await fetch(`${evolution.url}/message/sendText/${encodeURIComponent(evolution.instance)}`, {
    method: 'POST',
    headers: { apikey: evolution.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ number: to, text }),
  });
  if (!res.ok) {
    console.error('[WhatsApp Evolution] error', res.status, await res.text().catch(() => ''));
    return { ok: false, reason: `HTTP ${res.status}` };
  }
  return { ok: true };
}

/**
 * Envía y registra. Los mensajes libres fuera de la ventana ni se intentan
 * (Meta los rechazaría): se registran como fallidos para que se vea por qué.
 */
async function send(to, logPayload, plainText, metaBody, { template = false } = {}) {
  const free = canMessageFree(to);
  let result;
  try {
    if (usesWindow && !template && !free) {
      result = { ok: false, reason: 'Ventana de 24 h cerrada: Meta no permite mensajes libres a este cliente.' };
    } else if (provider === 'meta') {
      result = await metaCall(to, metaBody);
    } else if (provider === 'evolution') {
      result = await evolutionText(to, plainText);
    } else {
      console.log(`[WhatsApp simulado${template && !free ? ' · PAGADO' : ''}] → ${to}\n${plainText}\n`);
      result = { ok: true };
    }
  } catch (e) {
    console.error('[WhatsApp] fallo de red', e.message);
    result = { ok: false, reason: e.message };
  }
  const billable = usesWindow && template && !free && result.ok ? 1 : 0;
  log('out', to, { ...logPayload, ...(result.ok ? {} : { error: result.reason }) }, { billable, ok: result.ok ? 1 : 0 });
  return { ...result, billable: Boolean(billable) };
}

// ---------- API pública ----------

export const sendText = (to, text) =>
  send(to, { kind: 'text', text }, text, { type: 'text', text: { body: text } });

/** Mensaje con opciones. options: [{ id: 'CONFIRM:5', title: 'Confirmar' }] (máx. 3, título ≤ 20 caracteres). */
export function sendMenu(to, body, options) {
  saveMenu(to, options);
  return send(to, { kind: 'menu', text: body, options }, numbered(body, options), {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: body },
      action: { buttons: options.map((o) => ({ type: 'reply', reply: { id: o.id, title: o.title.slice(0, 20) } })) },
    },
  });
}

/** Mensaje con enlace (en Meta, botón "Agendar cita"). */
export const sendLink = (to, body, label, url) =>
  send(to, { kind: 'link', text: body, label, url }, `${body}\n\n👉 ${label}: ${url}`, {
    type: 'interactive',
    interactive: { type: 'cta_url', body: { text: body }, action: { name: 'cta_url', parameters: { display_text: label, url } } },
  });

/** Plantilla aprobada por Meta: la única forma de escribir fuera de la ventana (y se cobra). */
export function sendTemplate(to, templateName, params, body, options) {
  saveMenu(to, options);
  return send(to, { kind: 'template', template: templateName, text: body, options }, numbered(body, options), {
    type: 'template',
    template: {
      name: templateName,
      language: { code: meta.templateLang },
      components: [
        { type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) },
        ...options.map((o, i) => ({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: o.id }] })),
      ],
    },
  }, { template: true });
}

/** Resumen de uso del mes para el panel: cuánto fue gratis y cuánto se pagó. */
export function usageSince(from) {
  const r = get(`SELECT
      SUM(CASE WHEN direction = 'out' AND ok = 1 AND billable = 0 THEN 1 ELSE 0 END) AS free,
      SUM(CASE WHEN direction = 'out' AND billable = 1 THEN 1 ELSE 0 END) AS paid,
      SUM(CASE WHEN direction = 'out' AND ok = 0 THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS inbound
    FROM messages WHERE created_at >= ?`, from);
  const paid = r.paid || 0;
  return {
    provider, free: r.free || 0, paid, failed: r.failed || 0, inbound: r.inbound || 0,
    estimatedUsd: usesWindow ? Math.round(paid * config.utilityPriceUsd * 100) / 100 : 0,
    priceUsd: config.utilityPriceUsd,
  };
}
