// Recordatorios automáticos con el menor costo posible.
//
// Cada 5 minutos se decide, para cada cita próxima, si mandar el recordatorio ahora y cómo:
//   · GRATIS  si el cliente escribió en las últimas 24 h (ventana abierta): botones normales.
//   · GRATIS ADELANTADO  si la ventana se va a cerrar antes de la hora ideal (REMINDER_HOURS antes),
//     se manda un poco antes de que cierre, siempre que falten ≤ EARLY_REMINDER_MAX_HOURS para la cita.
//   · PAGADO  a la hora ideal, con plantilla de Meta, solo si no hubo forma gratis y REMINDER_PAID=on.
//   · OMITIR  si el cliente ya confirmó en los últimos 2 días, reservó hace muy poco o ya es tarde.
import { config } from './config.js';
import { all, run } from './db.js';
import { fmtDate, fmtTime } from './time.js';
import { getFull, describe } from './appointments.js';
import * as wa from './whatsapp.js';

const H = 3_600_000;
const EARLY_MARGIN = 45 * 60_000; // adelantar el envío cuando falten 45 min para que cierre la ventana

/** Decide qué hacer con el recordatorio de una cita. Devuelve 'wait' | 'free' | 'paid' | 'skip'. */
export function planReminder({ start, createdAt, confirmedAt, windowEnd, now, provider = config.whatsapp.provider }) {
  if (start - now < 1 * H) return 'skip';                               // demasiado tarde
  if (start - createdAt < 6 * H) return 'skip';                         // reservó hace poco: la confirmación basta
  if (confirmedAt && start - confirmedAt < 48 * H) return 'skip';       // ya confirmó hace poco
  // Si reservó con menos de REMINDER_HOURS de anticipación, la confirmación acaba de llegar:
  // el recordatorio se manda 3 h antes de la cita en lugar de minutos después de reservar.
  const ideal = start - createdAt < config.reminderHours * H ? start - 3 * H : start - config.reminderHours * H;
  const open = provider === 'evolution' || now < windowEnd - 60_000;

  if (now >= ideal) return open ? 'free' : config.reminderPaid ? 'paid' : 'skip';

  // Antes de la hora ideal: ¿la ventana va a cerrar antes? Entonces adelantarlo gratis.
  const closesBeforeIdeal = provider !== 'evolution' && windowEnd > now && windowEnd <= ideal;
  if (closesBeforeIdeal && start - windowEnd <= config.earlyReminderMaxHours * H && now >= windowEnd - EARLY_MARGIN) return 'free';
  return 'wait';
}

export async function sendReminder(id, mode = 'auto') {
  const a = getFull(id);
  if (!a?.client_phone) return null;
  const free = wa.canMessageFree(a.client_phone);
  if (mode === 'auto') mode = free ? 'free' : 'paid';
  run('UPDATE appointments SET reminder_sent_at = ? WHERE id = ?', Date.now(), id); // antes de enviar: nunca duplicar
  const hoursLeft = Math.round((a.start_ts - Date.now()) / H);
  const when = hoursLeft <= 30 ? 'mañana' : `el ${fmtDate(a.start_ts)}`;
  const body = `⏰ *Recordatorio:* ${a.client_name}, tu cita es ${when}.\n\n${describe(a)}\n\n¿Nos confirmas tu asistencia?`;
  const options = [{ id: `CONFIRM:${id}`, title: 'Confirmar' }, { id: `RESCHEDULE:${id}`, title: 'Reagendar' }];
  if (mode === 'free') return wa.sendMenu(a.client_phone, body, options);
  return wa.sendTemplate(a.client_phone, config.whatsapp.meta.reminderTemplate,
    [a.client_name, a.service_name, fmtDate(a.start_ts), fmtTime(a.start_ts), a.barber_name], body, options);
}

export async function runReminders(now = Date.now()) {
  const horizon = Math.max(config.reminderHours, config.earlyReminderMaxHours) * H;
  const candidates = all(
    `SELECT a.id, a.start_ts, a.created_at, a.confirmed_at, c.last_inbound_at
     FROM appointments a JOIN clients c ON c.id = a.client_id
     WHERE a.status IN ('booked','confirmed') AND a.reminder_sent_at IS NULL
       AND c.phone IS NOT NULL AND a.start_ts > ? AND a.start_ts <= ?`,
    now + H, now + horizon,
  );
  const stats = { free: 0, paid: 0 };
  for (const c of candidates) {
    const plan = planReminder({
      start: c.start_ts, createdAt: c.created_at, confirmedAt: c.confirmed_at,
      windowEnd: c.last_inbound_at ? c.last_inbound_at + 24 * H : 0, now,
    });
    if (plan !== 'free' && plan !== 'paid') continue;
    try {
      await sendReminder(c.id, plan);
      stats[plan] += 1;
    } catch (e) { console.error('recordatorio', c.id, e); }
  }
  return stats;
}

export function startReminderLoop() {
  const tick = () => runReminders()
    .then((s) => (s.free || s.paid) && console.log(`Recordatorios: ${s.free} gratis, ${s.paid} pagados`))
    .catch(console.error);
  tick();
  return setInterval(tick, 5 * 60_000);
}
