// Conversación del bot de WhatsApp (independiente del proveedor) y lectores de webhooks.
import crypto from 'node:crypto';
import { config } from './config.js';
import { get } from './db.js';
import { normalizePhone } from './security.js';
import * as wa from './whatsapp.js';
import {
  upsertClient, bookingLink, upcomingForClient, getFull, describe,
  confirmAppointment, cancelAppointment, blacklistMessage,
} from './appointments.js';

/**
 * Procesa un mensaje entrante normalizado.
 * msg = { phone, name, text?, payload? }  (payload = id de botón, p. ej. "CONFIRM:12")
 */
export async function handleIncoming({ phone: rawPhone, name, text, payload }) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return;
  const client = upsertClient(phone, name);
  wa.logInbound(phone, { text, payload }); // abre la ventana gratuita de 24 h

  // Respuesta numérica a un menú ("1", "2"...)
  if (!payload && text) payload = wa.resolveMenuReply(phone, text);

  if (payload) {
    const [action, idStr] = payload.split(':');
    const id = Number(idStr);
    const appt = id ? get('SELECT id, client_id FROM appointments WHERE id = ?', id) : null;
    if (!appt || appt.client_id !== client.id) return wa.sendText(phone, 'No encontramos esa cita. Escribe "hola" para ver tus opciones.');

    if (action === 'CONFIRM') return confirmAppointment(id, client.id);
    if (action === 'CANCEL') {
      const ok = await cancelAppointment(id, { by: 'client' });
      return ok || wa.sendText(phone, 'Esa cita ya no estaba activa.');
    }
    if (action === 'RESCHEDULE') {
      const a = getFull(id);
      if (!['booked', 'confirmed'].includes(a.status)) return wa.sendText(phone, 'Esa cita ya no está activa. Escribe "hola" para agendar una nueva.');
      if (client.blacklisted) return wa.sendText(phone, blacklistMessage());
      return wa.sendLink(phone,
        `Elige tu nuevo horario 🗓️\nTu cita actual (${describe(a).split('\n').slice(2, 4).join(' ')}) se mantiene hasta que confirmes la nueva.`,
        'Reagendar', bookingLink(phone, id));
    }
  }

  const who = client.name ? ` ${client.name.split(' ')[0]}` : '';
  if (client.blacklisted) return wa.sendText(phone, `Hola${who}. ${blacklistMessage()}`);

  const upcoming = upcomingForClient(client.id);
  if (upcoming) {
    const a = getFull(upcoming.id);
    const options = [{ id: `RESCHEDULE:${a.id}`, title: 'Reagendar' }, { id: `CANCEL:${a.id}`, title: 'Cancelar cita' }];
    if (a.status === 'booked') options.unshift({ id: `CONFIRM:${a.id}`, title: 'Confirmar' });
    return wa.sendMenu(phone, `Hola${who} 👋 Ya tienes una cita:\n\n${describe(a)}\n\n¿Qué deseas hacer?`, options);
  }

  return wa.sendLink(phone,
    `¡Hola${who}! 💈 Bienvenido a *${config.shopName}*.\nToca el enlace para elegir servicio, barbero, día y hora. Tu cita queda confirmada al instante.`,
    'Agendar cita', bookingLink(phone));
}

// ---------- Meta Cloud API ----------

export function metaVerify(req, res) {
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
  if (mode === 'subscribe' && token && token === config.whatsapp.meta.verifyToken) return res.send(challenge);
  res.sendStatus(403);
}

export function metaSignatureOk(req) {
  const secret = config.whatsapp.meta.appSecret;
  if (!secret) return true;
  const sig = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex');
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

export function parseMeta(body) {
  const out = [];
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      for (const m of v.messages || []) {
        const name = v.contacts?.find((c) => c.wa_id === m.from)?.profile?.name;
        out.push({
          phone: m.from, name,
          text: m.text?.body,
          payload: m.button?.payload || m.interactive?.button_reply?.id || m.interactive?.list_reply?.id,
        });
      }
    }
  }
  return out;
}

// ---------- Evolution API ----------

export function parseEvolution(body) {
  const event = String(body?.event || '').toLowerCase().replace('_', '.');
  if (event !== 'messages.upsert') return [];
  const list = Array.isArray(body.data) ? body.data : [body.data];
  // Chats nuevos pueden llegar con un identificador "@lid"; en ese caso el número real viene en senderPn/remoteJidAlt.
  const jidOf = (k) => [k.remoteJid, k.senderPn, k.remoteJidAlt].find((j) => String(j || '').endsWith('@s.whatsapp.net'));
  return list
    .filter((d) => d?.key && !d.key.fromMe && jidOf(d.key))
    .map((d) => ({
      phone: jidOf(d.key),
      name: d.pushName,
      text: d.message?.conversation || d.message?.extendedTextMessage?.text || '',
      payload: d.message?.buttonsResponseMessage?.selectedButtonId || d.message?.templateButtonReplyMessage?.selectedId,
    }));
}
