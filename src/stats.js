// Estadísticas para el tablero del dueño. Todo se calcula con SQL sobre citas "completed"
// (lo que realmente se cobró) salvo donde se indica.
import { all, get } from './db.js';
import { addDays, dateStr, dayBounds, fmtDate, toTs } from './time.js';

/** Resumen numérico de un rango [from, to). */
function totals(from, to) {
  const r = get(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'completed' THEN price END), 0) AS sales,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN price * commission_pct / 100.0 END), 0) AS commission,
      COUNT(CASE WHEN status = 'completed' THEN 1 END) AS services,
      COUNT(CASE WHEN status = 'no_show' THEN 1 END) AS noShows,
      COUNT(CASE WHEN status = 'cancelled' THEN 1 END) AS cancelled,
      COUNT(CASE WHEN status = 'completed' AND source = 'walkin' THEN 1 END) AS walkins,
      COUNT(DISTINCT CASE WHEN status = 'completed' THEN client_id END) AS clients
    FROM appointments WHERE start_ts >= ? AND start_ts < ?`, from, to);
  // Clientes cuya primera visita atendida cae en el rango.
  const newClients = get(`
    SELECT COUNT(*) AS n FROM (
      SELECT client_id, MIN(start_ts) AS first FROM appointments WHERE status = 'completed' GROUP BY client_id
    ) WHERE first >= ? AND first < ?`, from, to).n;
  const attended = r.services + r.noShows;
  return {
    ...r,
    newClients,
    avgTicket: r.services ? r.sales / r.services : 0,
    noShowRate: attended ? r.noShows / attended : 0,
    profit: r.sales - r.commission,
  };
}

/** Minutos disponibles de un barbero en un día según su horario, menos bloqueos. */
function openMinutes(barber, date) {
  const { start, end, weekday } = dayBounds(date);
  const wins = (JSON.parse(barber.hours || '{}')[weekday] || []).map(([o, c]) => [toTs(date, o), toTs(date, c)]);
  if (!wins.length) return 0;
  const blocks = all('SELECT start_ts, end_ts FROM blocks WHERE barber_id = ? AND start_ts < ? AND end_ts > ?', barber.id, end, start);
  let min = 0;
  for (const [o, c] of wins) {
    let free = c - o;
    for (const b of blocks) free -= Math.max(0, Math.min(c, b.end_ts) - Math.max(o, b.start_ts));
    min += Math.max(0, free) / 60000;
  }
  return min;
}

export function computeStats(rangeDays, today = dateStr()) {
  const days = [7, 30, 90].includes(rangeDays) ? rangeDays : 30;
  const toDate = addDays(today, 1);
  const fromDate = addDays(toDate, -days);
  const prevFrom = addDays(fromDate, -days);
  const from = dayBounds(fromDate).start; const to = dayBounds(toDate).start; const pFrom = dayBounds(prevFrom).start;

  const cur = totals(from, to);
  const prev = totals(pFrom, from);

  // Serie diaria de ventas (rellena días sin ventas con 0).
  const byDay = new Map(all(`
    SELECT date(start_ts / 1000, 'unixepoch', 'localtime') AS d, SUM(price) AS sales, COUNT(*) AS services
    FROM appointments WHERE status = 'completed' AND start_ts >= ? AND start_ts < ? GROUP BY d`, from, to).map((r) => [r.d, r]));
  const daily = Array.from({ length: days }, (_, i) => {
    const d = addDays(fromDate, i);
    return { date: d, sales: byDay.get(d)?.sales || 0, services: byDay.get(d)?.services || 0 };
  });

  const barbers = all(`
    SELECT b.id, b.name,
      COALESCE(SUM(CASE WHEN a.status = 'completed' THEN a.price END), 0) AS sales,
      COALESCE(SUM(CASE WHEN a.status = 'completed' THEN a.price * a.commission_pct / 100.0 END), 0) AS commission,
      COUNT(CASE WHEN a.status = 'completed' THEN 1 END) AS services,
      COUNT(CASE WHEN a.status = 'no_show' THEN 1 END) AS noShows
    FROM barbers b LEFT JOIN appointments a ON a.barber_id = b.id AND a.start_ts >= ? AND a.start_ts < ?
    WHERE b.active = 1 AND (b.bookable = 1 OR a.id IS NOT NULL)
    GROUP BY b.id ORDER BY sales DESC`, from, to);

  const services = all(`
    SELECT s.id, s.name, COUNT(a.id) AS services, COALESCE(SUM(a.price), 0) AS sales
    FROM services s LEFT JOIN appointments a ON a.service_id = s.id AND a.status = 'completed' AND a.start_ts >= ? AND a.start_ts < ?
    GROUP BY s.id HAVING services > 0 OR s.active = 1 ORDER BY sales DESC`, from, to);

  // Demanda por día de la semana y hora: citas reservadas (sin contar canceladas).
  const heat = all(`
    SELECT CAST(strftime('%w', start_ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS wd,
           CAST(strftime('%H', start_ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS h, COUNT(*) AS n
    FROM appointments WHERE status IN ('completed','no_show','booked','confirmed') AND start_ts >= ? AND start_ts < ?
    GROUP BY wd, h`, from, to);

  const topClients = all(`
    SELECT c.id, c.name, c.phone, COUNT(*) AS visits, SUM(a.price) AS spent, MAX(a.start_ts) AS last
    FROM appointments a JOIN clients c ON c.id = a.client_id
    WHERE a.status = 'completed' AND a.start_ts >= ? AND a.start_ts < ? AND c.phone IS NOT NULL
    GROUP BY c.id ORDER BY spent DESC LIMIT 5`, from, to);

  // Ocupación de los próximos 7 días: minutos reservados / minutos abiertos.
  const team = all('SELECT id, hours FROM barbers WHERE active = 1 AND bookable = 1');
  const upcoming = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(today, i);
    const { start, end } = dayBounds(d);
    const open = team.reduce((s, b) => s + openMinutes(b, d), 0);
    const r = get(`SELECT COALESCE(SUM(end_ts - start_ts), 0) / 60000.0 AS booked, COUNT(*) AS n FROM appointments
      WHERE status IN ('booked','confirmed','completed') AND start_ts >= ? AND start_ts < ?`, start, end);
    return { date: d, label: fmtDate(start), appointments: r.n, bookedMin: r.booked, openMin: open, rate: open ? Math.min(1, r.booked / open) : null };
  });

  // Citas pasadas que nadie marcó (afectan comisiones y faltas).
  const unmarked = get(`SELECT COUNT(*) AS n FROM appointments WHERE status IN ('booked','confirmed') AND end_ts < ?`, Date.now()).n;

  return {
    days, from: fromDate, to: today, label: `${fmtDate(from)} – ${fmtDate(to - 1)}`,
    current: cur, previous: prev, daily, barbers, services, heat, topClients, upcoming, unmarked,
  };
}
