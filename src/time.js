// Utilidades de fecha. El proceso corre en la zona horaria de la barbería (config.js fija TZ),
// así que los métodos "locales" de Date equivalen a la hora del negocio.
import './config.js';

const pad = (n) => String(n).padStart(2, '0');

export const isDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
export const isTimeStr = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

export function toTs(dateStr, timeStr = '00:00') {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, mi] = timeStr.split(':').map(Number);
  return new Date(y, m - 1, d, h, mi).getTime();
}

export function dayBounds(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = new Date(y, m - 1, d);
  return { start: start.getTime(), end: new Date(y, m - 1, d + 1).getTime(), weekday: start.getDay() };
}

export function dateStr(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addDays(dateString, n) {
  const [y, m, d] = dateString.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n).getTime());
}

export const fmtTime = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const fmtDate = (ts) =>
  new Date(ts).toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' });

/** Lunes de la semana que contiene dateString. */
export function weekStart(dateString) {
  const { weekday } = dayBounds(dateString);
  return addDays(dateString, -((weekday + 6) % 7));
}
