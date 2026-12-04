// Lógica de negocio de citas: reservar, reagendar, cancelar, asistencia y lista negra.
import { config } from './config.js';
import { get, run, tx, all } from './db.js';
import { signToken } from './security.js';
import { isFree, withinHours, ACTIVE_STATUSES } from './slots.js';
import { isDateStr, isTimeStr, toTs, fmtDate, fmtTime } from './time.js';
import * as wa from './whatsapp.js';
import * as gcal from './gcal.js';

export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function upsertClient(phone, name) {
  const existing = phone ? get('SELECT * FROM clients WHERE phone = ?', phone) : null;
  if (existing) {
    if (name && !existing.name) run('UPDATE clients SET name = ? WHERE id = ?', name, existing.id);
    return get('SELECT * FROM clients WHERE id = ?', existing.id);
  }
  const { lastInsertRowid } = run('INSERT INTO clients (phone, name, created_at) VALUES (?, ?, ?)', phone, name || null, Date.now());
  return get('SELECT * FROM clients WHERE id = ?', lastInsertRowid);
}

/** Enlace personal de reserva (el teléfono viaja firmado, el cliente no lo escribe). */
export function bookingLink(phone, rescheduleId) {
  const t = signToken({ p: phone, ...(rescheduleId ? { r: rescheduleId } : {}) }, 3 * 86_400_000);
  return `${config.publicUrl}/reservar?t=${encodeURIComponent(t)}`;
}

export const getFull = (id) => get(`
  SELECT a.*, c.name AS client_name, c.phone AS client_phone, c.no_shows, c.blacklisted,
         b.name AS barber_name, s.name AS service_name, s.duration_min
  FROM appointments a
  JOIN clients c ON c.id = a.client_id
  JOIN barbers b ON b.id = a.barber_id
  JOIN services s ON s.id = a.service_id
  WHERE a.id = ?`, id);

export const upcomingForClient = (clientId) => get(
  `SELECT id FROM appointments WHERE client_id = ? AND status IN ('booked','confirmed') AND start_ts > ? ORDER BY start_ts LIMIT 1`,
  clientId, Date.now());

export const describe = (a) =>
  `💈 ${a.service_name}\n👤 Barbero: ${a.barber_name}\n📅 ${fmtDate(a.start_ts)}\n🕒 ${fmtTime(a.start_ts)} h` +
  (config.shopAddress ? `\n📍 ${config.shopAddress}` : '');

export function blacklistMessage() {
  return `Por inasistencias anteriores, tu cuenta no puede agendar en línea. ` +
    `Comunícate directamente con ${config.shopName}${config.shopContactPhone ? ` al ${config.shopContactPhone}` : ''} para reservar.`;
}

/** Crea una cita (o reagenda si viene rescheduleId). Valida disponibilidad dentro de una transacción. */
export function createBooking({ phone, name, serviceId, barberId, date, time, rescheduleId }) {
  if (!phone) throw new AppError(400, 'Teléfono inválido.');
  if (!name || name.trim().length < 2) throw new AppError(400, 'Escribe tu nombre.');
  if (!isDateStr(date) || !isTimeStr(time)) throw new AppError(400, 'Fecha u hora inválida.');
  const service = get('SELECT * FROM services WHERE id = ? AND active = 1', Number(serviceId));
  if (!service) throw new AppError(400, 'Servicio no disponible.');

  const client = upsertClient(phone, name.trim().slice(0, 60));
  if (client.blacklisted) throw new AppError(403, blacklistMessage());

  let old = null;
  if (rescheduleId) {
    old = get(`SELECT * FROM appointments WHERE id = ? AND client_id = ? AND status IN ('booked','confirmed')`, rescheduleId, client.id);
    if (!old) throw new AppError(400, 'La cita que quieres reagendar ya no está activa.');
  } else if (upcomingForClient(client.id)) {
    throw new AppError(409, 'Ya tienes una cita próxima. Escríbenos por WhatsApp si quieres reagendarla o cancelarla.');
  }

  const start = toTs(date, time);
  const end = start + service.duration_min * 60_000;
  if (start < Date.now() + config.minLeadMin * 60_000) throw new AppError(400, 'Ese horario ya no está disponible.');

  const id = tx(() => {
    const candidates = barberId === 'any'
      ? all(`SELECT b.* FROM barbers b WHERE active = 1 AND bookable = 1
             ORDER BY (SELECT COUNT(*) FROM appointments a WHERE a.barber_id = b.id AND a.status IN ${ACTIVE_STATUSES}
                       AND a.start_ts >= ? AND a.start_ts < ?), RANDOM()`, start - 86_400_000, start + 86_400_000)
      : all('SELECT * FROM barbers WHERE id = ? AND active = 1 AND bookable = 1', Number(barberId));
    const barber = candidates.find((b) => withinHours(b, date, start, end) && isFree(b.id, start, end));
    if (!barber) throw new AppError(409, 'Ese horario acaba de ocuparse. Elige otro, por favor.');

    const { lastInsertRowid } = run(
      `INSERT INTO appointments (client_id, barber_id, service_id, start_ts, end_ts, price, commission_pct, rescheduled_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      client.id, barber.id, service.id, start, end, service.price, barber.commission_pct, old?.id ?? null, Date.now());
    if (old) run(`UPDATE appointments SET status = 'rescheduled' WHERE id = ?`, old.id);
    return Number(lastInsertRowid);
  });

  // Efectos externos fuera de la transacción (no bloquean la respuesta).
  afterBooking(id, old).catch((e) => console.error('afterBooking', e));
  return getFull(id);
}

/** Qué recordatorio esperar. Sin recordatorios pagados, solo llega si la cita cae dentro de la ventana gratuita. */
function reminderNote(start) {
  const H = 3_600_000;
  const ahead = start - Date.now();
  if (ahead < config.reminderHours * H) return 'Te enviaremos un recordatorio unas horas antes.';
  const freeReach = 24 * H + config.earlyReminderMaxHours * H; // ventana de 24 h + adelanto máximo
  if (config.reminderPaid || config.whatsapp.provider === 'evolution' || ahead <= freeReach) return 'Te enviaremos un recordatorio antes de tu cita.';
  return 'Guarda este mensaje: aquí tienes los botones para reagendar o cancelar si lo necesitas.';
}

async function afterBooking(id, old) {
  const a = getFull(id);
  if (old) await gcal.deleteEvent(get('SELECT * FROM barbers WHERE id = ?', old.barber_id), old.gcal_event_id);
  const barber = get('SELECT * FROM barbers WHERE id = ?', a.barber_id);
  const eventId = await gcal.createEvent(barber, {
    summary: `${a.service_name} · ${a.client_name}`,
    description: `Cliente: ${a.client_name}\nWhatsApp: +${a.client_phone}\nBarbero: ${a.barber_name}`,
    start: a.start_ts, end: a.end_ts,
  });
  if (eventId) run('UPDATE appointments SET gcal_event_id = ? WHERE id = ?', eventId, id);

  const body = `✅ *${old ? 'Cita reagendada' : 'Cita agendada'}*, ${a.client_name}\n\n${describe(a)}\n\n` +
    reminderNote(a.start_ts);
  const options = [{ id: `RESCHEDULE:${id}`, title: 'Reagendar' }, { id: `CANCEL:${id}`, title: 'Cancelar cita' }];
  // Gratis si el cliente escribió en las últimas 24 h (lo normal cuando llega desde el chat).
  if (wa.canMessageFree(a.client_phone)) return wa.sendMenu(a.client_phone, body, options);
  // Reservó desde Google Maps/la web sin chatear: por defecto NO se paga una plantilla; la página
  // de confirmación le muestra un botón para escribirnos y así recibir todo gratis.
  if (config.whatsapp.meta.confirmTemplate) {
    await wa.sendTemplate(a.client_phone, config.whatsapp.meta.confirmTemplate,
      [a.client_name, a.service_name, fmtDate(a.start_ts), fmtTime(a.start_ts), a.barber_name], body, options);
  }
}

export async function confirmAppointment(id, clientId) {
  const a = getFull(id);
  if (!a || a.client_id !== clientId) return wa.sendText(a?.client_phone || '', 'No encontramos esa cita.');
  if (!['booked', 'confirmed'].includes(a.status) || a.start_ts < Date.now()) {
    return wa.sendText(a.client_phone, 'Esa cita ya no está activa. Escríbenos "hola" para agendar una nueva.');
  }
  run(`UPDATE appointments SET status = 'confirmed', confirmed_at = ? WHERE id = ?`, Date.now(), id);
  return wa.sendText(a.client_phone, `👍 ¡Gracias, ${a.client_name}! Tu cita quedó confirmada.\n\n${describe(a)}\n\nTe esperamos.`);
}

export async function cancelAppointment(id, { by = 'client' } = {}) {
  const a = getFull(id);
  if (!a || !['booked', 'confirmed'].includes(a.status)) return false;
  run(`UPDATE appointments SET status = 'cancelled' WHERE id = ?`, id);
  await gcal.deleteEvent(get('SELECT * FROM barbers WHERE id = ?', a.barber_id), a.gcal_event_id);
  let notified = true;
  if (by === 'client') {
    await wa.sendText(a.client_phone, `Tu cita del ${fmtDate(a.start_ts)} a las ${fmtTime(a.start_ts)} fue cancelada. Escríbenos cuando quieras agendar de nuevo. 💈`);
  } else if (a.client_phone) {
    notified = (await wa.sendText(a.client_phone, `Hola ${a.client_name}, lamentamos avisarte que tu cita del ${fmtDate(a.start_ts)} a las ${fmtTime(a.start_ts)} fue cancelada por la barbería. Escríbenos para elegir otro horario.`)).ok;
  }
  return { notified };
}

/**
 * Cambia el estado desde el panel. Marcar "no_show" suma una inasistencia y, al llegar al
 * límite (NO_SHOW_LIMIT), manda al cliente a la lista negra. Deshacerlo la resta.
 */
export async function setStatus(id, status) {
  const allowed = ['booked', 'confirmed', 'completed', 'no_show', 'cancelled'];
  if (!allowed.includes(status)) throw new AppError(400, 'Estado inválido.');
  const a = getFull(id);
  if (!a) throw new AppError(404, 'Cita no encontrada.');
  if (a.status === status) return a;
  if (status === 'cancelled') {
    const r = await cancelAppointment(id, { by: 'shop' });
    return { ...getFull(id), notified: r ? r.notified : true };
  }
  if (['booked', 'confirmed'].includes(status) && !isFree(a.barber_id, a.start_ts, a.end_ts, a.id)) {
    throw new AppError(409, 'Ese horario ya está ocupado.');
  }
  tx(() => {
    run('UPDATE appointments SET status = ? WHERE id = ?', status, id);
    if (status === 'no_show') {
      run(`UPDATE clients SET no_shows = no_shows + 1,
           blacklisted = CASE WHEN no_shows + 1 >= ? THEN 1 ELSE blacklisted END WHERE id = ?`, config.noShowLimit, a.client_id);
    } else if (a.status === 'no_show') {
      run('UPDATE clients SET no_shows = MAX(no_shows - 1, 0) WHERE id = ?', a.client_id);
    }
  });
  return getFull(id);
}

/** Cliente que llega sin cita: se registra como completado para que cuente en comisiones. */
export function createWalkIn({ barberId, serviceId, name, phone }) {
  const service = get('SELECT * FROM services WHERE id = ?', Number(serviceId));
  const barber = get('SELECT * FROM barbers WHERE id = ? AND active = 1', Number(barberId));
  if (!service || !barber) throw new AppError(400, 'Servicio o barbero inválido.');
  const client = upsertClient(phone || null, (name || 'Cliente sin cita').slice(0, 60));
  const start = Date.now();
  const { lastInsertRowid } = run(
    `INSERT INTO appointments (client_id, barber_id, service_id, start_ts, end_ts, status, price, commission_pct, source, created_at)
     VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, 'walkin', ?)`,
    client.id, barber.id, service.id, start, start + service.duration_min * 60_000, service.price, barber.commission_pct, start);
  return getFull(Number(lastInsertRowid));
}
