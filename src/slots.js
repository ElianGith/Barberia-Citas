// Cálculo de disponibilidad: horario del barbero − citas activas − bloqueos personales.
import { config } from './config.js';
import { all, get } from './db.js';
import { dayBounds, toTs, fmtTime } from './time.js';

export const ACTIVE_STATUSES = "('booked','confirmed','completed')";

export function busyIntervals(barberId, from, to, excludeApptId = 0) {
  const appts = all(
    `SELECT start_ts AS s, end_ts AS e FROM appointments
     WHERE barber_id = ? AND status IN ${ACTIVE_STATUSES} AND start_ts < ? AND end_ts > ? AND id != ?`,
    barberId, to, from, excludeApptId,
  );
  const blocks = all(
    'SELECT start_ts AS s, end_ts AS e FROM blocks WHERE barber_id = ? AND start_ts < ? AND end_ts > ?',
    barberId, to, from,
  );
  return [...appts, ...blocks];
}

export function isFree(barberId, start, end, excludeApptId = 0) {
  return busyIntervals(barberId, start, end, excludeApptId).length === 0;
}

/** ¿El intervalo cae dentro del horario laboral del barbero? */
export function withinHours(barber, dateString, start, end) {
  const { weekday } = dayBounds(dateString);
  const windows = JSON.parse(barber.hours || '{}')[weekday] || [];
  return windows.some(([o, c]) => start >= toTs(dateString, o) && end <= toTs(dateString, c));
}

export function barberSlots(barber, dateString, durationMin, now = Date.now()) {
  const { start: dayStart, end: dayEnd, weekday } = dayBounds(dateString);
  const windows = JSON.parse(barber.hours || '{}')[weekday] || [];
  if (!windows.length) return [];
  const busy = busyIntervals(barber.id, dayStart, dayEnd);
  const dur = durationMin * 60_000;
  const step = config.slotStepMin * 60_000;
  const earliest = now + config.minLeadMin * 60_000;
  const out = [];
  for (const [open, close] of windows) {
    const closeTs = toTs(dateString, close);
    for (let t = toTs(dateString, open); t + dur <= closeTs; t += step) {
      if (t < earliest) continue;
      if (busy.some((b) => t < b.e && t + dur > b.s)) continue;
      out.push(t);
    }
  }
  return out;
}

export const bookableBarbers = () =>
  all("SELECT * FROM barbers WHERE active = 1 AND bookable = 1 ORDER BY name");

/**
 * Horarios libres para un servicio. barberId = número o 'any' (cualquier barbero).
 * Devuelve [{ time: 'HH:MM', barberIds: [..] }]
 */
export function availableSlots(serviceId, barberId, dateString) {
  const service = get('SELECT * FROM services WHERE id = ? AND active = 1', serviceId);
  if (!service) return [];
  const barbers = bookableBarbers().filter((b) => barberId === 'any' || b.id === Number(barberId));
  const map = new Map();
  for (const b of barbers) {
    for (const ts of barberSlots(b, dateString, service.duration_min)) {
      if (!map.has(ts)) map.set(ts, []);
      map.get(ts).push(b.id);
    }
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([ts, ids]) => ({ time: fmtTime(ts), barberIds: ids }));
}
