import { config } from './config.js';
import express from 'express';
import path from 'node:path';
import QRCode from 'qrcode';
import { db, all, get, run } from './db.js';
import { hashPin, verifyPin, signToken, verifyToken, parseCookies, normalizePhone } from './security.js';
import { availableSlots, bookableBarbers } from './slots.js';
import { isDateStr, isTimeStr, toTs, dateStr, addDays, dayBounds, weekStart, fmtTime, fmtDate } from './time.js';
import { AppError, createBooking, getFull, setStatus, createWalkIn } from './appointments.js';
import { handleIncoming, metaVerify, metaSignatureOk, parseMeta, parseEvolution } from './bot.js';
import { startReminderLoop, runReminders, sendReminder } from './reminders.js';
import { canMessageFree, usageSince } from './whatsapp.js';
import { computeStats } from './stats.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

const pub = path.resolve('public');
const page = (file) => (_req, res) => res.sendFile(path.join(pub, file));
app.get('/', (_req, res) => res.redirect('/reservar'));
app.get('/reservar', page('reservar.html'));
app.get('/panel', page('panel.html'));
app.use(express.static(pub, { index: false }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ================= Público: reservas =================

app.get('/api/public/info', (req, res) => {
  const session = verifyToken(req.query.t);
  const client = session ? get('SELECT name, blacklisted FROM clients WHERE phone = ?', session.p) : null;
  const resch = session?.r ? getFull(session.r) : null;
  const days = Array.from({ length: config.bookingDays }, (_, i) => {
    const d = addDays(dateStr(), i);
    return { date: d, label: fmtDate(dayBounds(d).start) };
  });
  res.json({
    shop: {
      name: config.shopName, address: config.shopAddress, currency: config.currency, mapsUrl: config.shopMapsUrl,
      tagline: config.shopTagline, logo: config.shopLogo, contactPhone: config.shopContactPhone,
    },
    services: all('SELECT id, name, duration_min, price FROM services WHERE active = 1 ORDER BY id'),
    barbers: bookableBarbers().map((b) => ({ id: b.id, name: b.name })),
    days,
    session: session ? {
      phoneMasked: `+${session.p.slice(0, -4).replace(/\d/g, '•')}${session.p.slice(-4)}`,
      name: client?.name || '',
      blacklisted: Boolean(client?.blacklisted),
      reschedule: resch && ['booked', 'confirmed'].includes(resch.status)
        ? { id: resch.id, serviceId: resch.service_id, barberId: resch.barber_id, label: `${resch.service_name} · ${fmtDate(resch.start_ts)} ${fmtTime(resch.start_ts)}` }
        : null,
    } : null,
  });
});

app.get('/api/public/slots', (req, res) => {
  const { service, barber = 'any', date } = req.query;
  if (!isDateStr(date)) throw new AppError(400, 'Fecha inválida.');
  res.json(availableSlots(Number(service), barber === 'any' ? 'any' : Number(barber), date));
});

app.post('/api/public/book', (req, res) => {
  const b = req.body || {};
  const session = verifyToken(b.t);
  const phone = session ? session.p : normalizePhone(b.phone);
  if (!phone) throw new AppError(400, 'Escribe un número de WhatsApp válido (10 dígitos).');
  const a = createBooking({
    phone, name: b.name, serviceId: b.serviceId, barberId: b.barberId === 'any' ? 'any' : Number(b.barberId),
    date: b.date, time: b.time, rescheduleId: session?.r,
  });
  // Si el cliente no ha escrito por WhatsApp en 24 h (p. ej. llegó desde Google Maps), Meta no deja
  // escribirle gratis: le damos un botón para que él nos escriba y así abra la ventana gratuita.
  const needsChat = config.whatsapp.provider !== 'evolution' && !canMessageFree(phone) && !config.whatsapp.meta.confirmTemplate;
  const msg = `Hola, acabo de agendar mi cita #${a.id} (${a.service_name}, ${fmtDate(a.start_ts)} ${fmtTime(a.start_ts)})`;
  res.json({
    id: a.id, service: a.service_name, barber: a.barber_name, date: fmtDate(a.start_ts), time: fmtTime(a.start_ts),
    whatsappConfirm: needsChat && config.shopPhone ? `https://wa.me/${config.shopPhone}?text=${encodeURIComponent(msg)}` : null,
  });
});

// ================= Sesión del panel =================

const loginAttempts = new Map();
app.post('/api/auth/login', (req, res) => {
  const key = req.ip;
  const att = loginAttempts.get(key) || { n: 0, until: 0 };
  if (att.until > Date.now()) throw new AppError(429, 'Demasiados intentos. Espera unos minutos.');
  const pin = String(req.body?.pin || '');
  const barber = all('SELECT * FROM barbers WHERE active = 1 AND pin_hash IS NOT NULL').find((x) => verifyPin(pin, x.pin_hash));
  if (!barber) {
    att.n += 1;
    if (att.n >= 5) { att.n = 0; att.until = Date.now() + 5 * 60_000; }
    loginAttempts.set(key, att);
    throw new AppError(401, 'PIN incorrecto.');
  }
  loginAttempts.delete(key);
  const token = signToken({ b: barber.id }, 30 * 86_400_000);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${config.publicUrl.startsWith('https') ? '; Secure' : ''}`);
  res.json({ ok: true });
});

app.post('/api/auth/logout', (_req, res) => {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

function auth(req, _res, next) {
  const s = verifyToken(parseCookies(req.headers.cookie).sid);
  const user = s && get('SELECT id, name, role, commission_pct FROM barbers WHERE id = ? AND active = 1', s.b);
  if (!user) throw new AppError(401, 'Inicia sesión.');
  req.user = user;
  req.isAdmin = user.role === 'admin';
  next();
}
const admin = (req, _res, next) => { if (!req.isAdmin) throw new AppError(403, 'Solo administrador.'); next(); };

/** Barbero sobre el que se actúa: el propio, o el elegido si es admin. */
const targetBarber = (req, value) => (req.isAdmin && value && value !== 'all' ? Number(value) : req.user.id);

app.get('/api/me', auth, (req, res) => {
  res.json({
    user: req.user, isAdmin: req.isAdmin, currency: config.currency, shopName: config.shopName, shopLogo: config.shopLogo,
    shop: req.isAdmin ? { address: config.shopAddress, contactPhone: config.shopContactPhone, mapsUrl: config.shopMapsUrl, tagline: config.shopTagline,
      publicUrl: config.publicUrl, provider: config.whatsapp.provider, reminderHours: config.reminderHours, noShowLimit: config.noShowLimit, bookingDays: config.bookingDays } : undefined,
    barbers: all('SELECT id, name FROM barbers WHERE active = 1 AND bookable = 1 ORDER BY name'),
    services: all('SELECT id, name, duration_min, price FROM services WHERE active = 1 ORDER BY id'),
    today: dateStr(),
  });
});

// ================= Panel: agenda del día =================

app.get('/api/panel/agenda', auth, (req, res) => {
  const date = isDateStr(req.query.date) ? req.query.date : dateStr();
  const { start, end } = dayBounds(date);
  const all_ = req.isAdmin && (!req.query.barber || req.query.barber === 'all');
  const barberFilter = all_ ? '' : 'AND a.barber_id = ' + targetBarber(req, req.query.barber);
  const appts = all(`
    SELECT a.id, a.start_ts, a.end_ts, a.status, a.price, a.commission_pct, a.source, a.reminder_sent_at,
           c.name AS client_name, c.phone AS client_phone, c.no_shows, c.blacklisted,
           s.name AS service_name, b.name AS barber_name, a.barber_id
    FROM appointments a JOIN clients c ON c.id = a.client_id JOIN services s ON s.id = a.service_id JOIN barbers b ON b.id = a.barber_id
    WHERE a.start_ts >= ? AND a.start_ts < ? AND a.status NOT IN ('rescheduled') ${barberFilter}
    ORDER BY a.start_ts`, start, end);
  const blocks = all(`
    SELECT bl.*, b.name AS barber_name FROM blocks bl JOIN barbers b ON b.id = bl.barber_id
    WHERE bl.start_ts < ? AND bl.end_ts > ? ${all_ ? '' : 'AND bl.barber_id = ' + targetBarber(req, req.query.barber)}
    ORDER BY bl.start_ts`, end, start);
  const done = appts.filter((a) => a.status === 'completed');
  const who = all_ ? '' : 'AND barber_id = ' + targetBarber(req, req.query.barber);
  // Semana (lun-dom) que contiene la fecha: número de citas por día para la tira de días.
  const ws = weekStart(date);
  const wFrom = dayBounds(ws).start; const wTo = dayBounds(addDays(ws, 7)).start;
  const counts = new Map(all(`SELECT date(start_ts / 1000, 'unixepoch', 'localtime') AS d, COUNT(*) AS n FROM appointments
    WHERE start_ts >= ? AND start_ts < ? AND status IN ('booked','confirmed','completed') ${who} GROUP BY d`, wFrom, wTo).map((r) => [r.d, r.n]));
  const week = Array.from({ length: 7 }, (_, i) => { const d = addDays(ws, i); return { date: d, count: counts.get(d) || 0 }; });
  // Citas que ya terminaron y siguen sin marcar (últimos 30 días), agrupadas por día.
  const unmarked = all(`SELECT date(start_ts / 1000, 'unixepoch', 'localtime') AS date, COUNT(*) AS n FROM appointments
    WHERE status IN ('booked','confirmed') AND end_ts < ? AND start_ts > ? ${who} GROUP BY date ORDER BY date`, Date.now(), Date.now() - 30 * 86400000);
  res.json({
    date, label: fmtDate(start), week, unmarked,
    appointments: appts.map((a) => ({ ...a, time: fmtTime(a.start_ts), endTime: fmtTime(a.end_ts) })),
    blocks: blocks.map((b) => ({ ...b, time: fmtTime(b.start_ts), endTime: fmtTime(b.end_ts) })),
    summary: {
      total: appts.filter((a) => !['cancelled'].includes(a.status)).length,
      completed: done.length,
      pending: appts.filter((a) => ['booked', 'confirmed'].includes(a.status)).length,
      sales: done.reduce((s, a) => s + a.price, 0),
      commission: done.reduce((s, a) => s + (a.price * a.commission_pct) / 100, 0),
    },
  });
});

app.post('/api/panel/appointments/:id/status', auth, wrap(async (req, res) => {
  const a = getFull(Number(req.params.id));
  if (!a || (!req.isAdmin && a.barber_id !== req.user.id)) throw new AppError(404, 'Cita no encontrada.');
  const updated = await setStatus(a.id, req.body?.status);
  res.json({ ok: true, status: updated.status, blacklisted: Boolean(updated.blacklisted), no_shows: updated.no_shows, notified: updated.notified ?? true });
}));

app.post('/api/panel/walkin', auth, (req, res) => {
  const a = createWalkIn({
    barberId: targetBarber(req, req.body?.barberId), serviceId: req.body?.serviceId,
    name: req.body?.name, phone: normalizePhone(req.body?.phone),
  });
  res.json({ ok: true, id: a.id });
});

// ================= Panel: bloqueos personales =================

app.post('/api/panel/blocks', auth, (req, res) => {
  const b = req.body || {};
  const barberId = targetBarber(req, b.barberId);
  let start; let end;
  const now = Date.now();
  if (b.preset === 'hour') {
    start = Math.floor(now / (15 * 60_000)) * 15 * 60_000;
    end = start + 60 * 60_000;
  } else if (b.preset === 'rest_of_day') {
    start = Math.floor(now / (15 * 60_000)) * 15 * 60_000;
    end = dayBounds(dateStr()).end;
  } else if (b.preset === 'full_day' && isDateStr(b.date)) {
    ({ start, end } = dayBounds(b.date));
  } else if (isDateStr(b.date) && isTimeStr(b.from) && isTimeStr(b.to)) {
    start = toTs(b.date, b.from);
    end = toTs(b.date, b.to);
  } else {
    throw new AppError(400, 'Indica fecha y horas del bloqueo.');
  }
  if (end <= start) throw new AppError(400, 'La hora final debe ser posterior a la inicial.');
  const conflicts = all(`SELECT a.id, a.start_ts, c.name FROM appointments a JOIN clients c ON c.id = a.client_id
    WHERE a.barber_id = ? AND a.status IN ('booked','confirmed') AND a.start_ts < ? AND a.end_ts > ?`, barberId, end, start);
  const { lastInsertRowid } = run('INSERT INTO blocks (barber_id, start_ts, end_ts, reason) VALUES (?, ?, ?, ?)',
    barberId, start, end, String(b.reason || 'Personal').slice(0, 80));
  res.json({
    ok: true, id: Number(lastInsertRowid),
    warning: conflicts.length
      ? `Ojo: hay ${conflicts.length} cita(s) en ese horario (${conflicts.map((c) => `${fmtTime(c.start_ts)} ${c.name}`).join(', ')}). Siguen activas; cancélalas desde la agenda si es necesario.`
      : null,
  });
});

app.delete('/api/panel/blocks/:id', auth, (req, res) => {
  const bl = get('SELECT * FROM blocks WHERE id = ?', Number(req.params.id));
  if (!bl || (!req.isAdmin && bl.barber_id !== req.user.id)) throw new AppError(404, 'Bloqueo no encontrado.');
  run('DELETE FROM blocks WHERE id = ?', bl.id);
  res.json({ ok: true });
});

// ================= Comisiones =================

app.get('/api/panel/earnings', auth, (req, res) => {
  const date = isDateStr(req.query.date) ? req.query.date : dateStr();
  const period = ['day', 'week', 'month'].includes(req.query.period) ? req.query.period : 'day';
  let fromDate = date; let toDate = addDays(date, 1);
  if (period === 'week') { fromDate = weekStart(date); toDate = addDays(fromDate, 7); }
  if (period === 'month') { fromDate = `${date.slice(0, 7)}-01`; const [y, m] = date.split('-').map(Number); toDate = dateStr(new Date(y, m, 1).getTime()); }
  const from = dayBounds(fromDate).start; const to = dayBounds(toDate).start;
  const rows = all(`
    SELECT b.id, b.name,
           COUNT(a.id) AS services,
           COALESCE(SUM(a.price), 0) AS sales,
           COALESCE(SUM(a.price * a.commission_pct / 100.0), 0) AS commission
    FROM barbers b
    LEFT JOIN appointments a ON a.barber_id = b.id AND a.status = 'completed' AND a.start_ts >= ? AND a.start_ts < ?
    WHERE b.active = 1 AND (b.bookable = 1 OR a.id IS NOT NULL) ${req.isAdmin ? '' : 'AND b.id = ' + req.user.id}
    GROUP BY b.id ORDER BY commission DESC`, from, to);
  const noShows = get(`SELECT COUNT(*) AS n FROM appointments WHERE status = 'no_show' AND start_ts >= ? AND start_ts < ?
    ${req.isAdmin ? '' : 'AND barber_id = ' + req.user.id}`, from, to).n;
  const perDay = new Map(all(`SELECT date(start_ts / 1000, 'unixepoch', 'localtime') AS d, SUM(price) AS sales,
      SUM(price * commission_pct / 100.0) AS commission, COUNT(*) AS services
    FROM appointments WHERE status = 'completed' AND start_ts >= ? AND start_ts < ? ${req.isAdmin ? '' : 'AND barber_id = ' + req.user.id}
    GROUP BY d`, from, to).map((r) => [r.d, r]));
  const daily = [];
  if (period !== 'day') for (let d = fromDate; d < toDate; d = addDays(d, 1)) daily.push({ date: d, sales: perDay.get(d)?.sales || 0, commission: perDay.get(d)?.commission || 0, services: perDay.get(d)?.services || 0 });
  res.json({
    period, from: fromDate, to: addDays(toDate, -1),
    label: period === 'day' ? fmtDate(from) : `${fmtDate(from)} – ${fmtDate(to - 1)}`,
    rows, daily,
    totals: {
      services: rows.reduce((s, r) => s + r.services, 0),
      sales: rows.reduce((s, r) => s + r.sales, 0),
      commission: rows.reduce((s, r) => s + r.commission, 0),
      noShows,
    },
  });
});

// ================= Administración =================

app.get('/api/admin/clients', auth, admin, (req, res) => {
  const q = `%${String(req.query.q || '').trim()}%`;
  const onlyBlack = req.query.filter === 'blacklist';
  const onlyRisk = req.query.filter === 'risk';
  res.json(all(`
    SELECT c.*,
      (SELECT COUNT(*) FROM appointments a WHERE a.client_id = c.id AND a.status = 'completed') AS visits,
      (SELECT MAX(start_ts) FROM appointments a WHERE a.client_id = c.id AND a.status = 'completed') AS last_visit
    FROM clients c
    WHERE (c.name LIKE ? OR c.phone LIKE ?) ${onlyBlack ? 'AND c.blacklisted = 1' : ''} ${onlyRisk ? 'AND c.no_shows > 0' : ''}
    ORDER BY c.blacklisted DESC, c.no_shows DESC, c.id DESC LIMIT 200`, q, q));
});

app.put('/api/admin/clients/:id', auth, admin, (req, res) => {
  const c = get('SELECT * FROM clients WHERE id = ?', Number(req.params.id));
  if (!c) throw new AppError(404, 'Cliente no encontrado.');
  const b = req.body || {};
  run('UPDATE clients SET blacklisted = ?, no_shows = ?, notes = ? WHERE id = ?',
    b.blacklisted === undefined ? c.blacklisted : (b.blacklisted ? 1 : 0),
    b.resetNoShows ? 0 : c.no_shows,
    b.notes === undefined ? c.notes : String(b.notes).slice(0, 300), c.id);
  res.json(get('SELECT * FROM clients WHERE id = ?', c.id));
});

app.get('/api/admin/barbers', auth, admin, (_req, res) => {
  res.json(all('SELECT id, name, phone, role, commission_pct, hours, bookable, calendar_id, active FROM barbers ORDER BY role DESC, name'));
});

function validHours(h) {
  const obj = typeof h === 'string' ? JSON.parse(h) : h;
  for (const [day, wins] of Object.entries(obj || {})) {
    if (!/^[0-6]$/.test(day) || !Array.isArray(wins)) throw new AppError(400, 'Horario inválido.');
    for (const w of wins) if (!isTimeStr(w[0]) || !isTimeStr(w[1]) || w[0] >= w[1]) throw new AppError(400, 'Horario inválido.');
  }
  return JSON.stringify(obj || {});
}

app.post('/api/admin/barbers', auth, admin, (req, res) => {
  const b = req.body || {};
  if (!b.name || !/^\d{4,8}$/.test(String(b.pin || ''))) throw new AppError(400, 'Nombre y PIN (4 a 8 dígitos) son obligatorios.');
  if (all('SELECT pin_hash FROM barbers WHERE pin_hash IS NOT NULL').some((x) => verifyPin(b.pin, x.pin_hash))) throw new AppError(409, 'Ese PIN ya está en uso.');
  const { lastInsertRowid } = run(
    'INSERT INTO barbers (name, phone, role, pin_hash, commission_pct, hours, bookable, calendar_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    String(b.name).slice(0, 40), normalizePhone(b.phone), b.role === 'admin' ? 'admin' : 'barber', hashPin(b.pin),
    Number(b.commission_pct) || 0, validHours(b.hours), b.bookable === false ? 0 : 1, b.calendar_id || null);
  res.json({ id: Number(lastInsertRowid) });
});

app.put('/api/admin/barbers/:id', auth, admin, (req, res) => {
  const cur = get('SELECT * FROM barbers WHERE id = ?', Number(req.params.id));
  if (!cur) throw new AppError(404, 'Barbero no encontrado.');
  const b = req.body || {};
  if (b.pin) {
    if (!/^\d{4,8}$/.test(String(b.pin))) throw new AppError(400, 'El PIN debe tener de 4 a 8 dígitos.');
    if (all('SELECT pin_hash FROM barbers WHERE id != ? AND pin_hash IS NOT NULL', cur.id).some((x) => verifyPin(b.pin, x.pin_hash))) throw new AppError(409, 'Ese PIN ya está en uso.');
  }
  if (cur.id === req.user.id && (b.active === false || (b.role && b.role !== 'admin'))) throw new AppError(400, 'No puedes quitarte el acceso de administrador.');
  run(`UPDATE barbers SET name = ?, phone = ?, role = ?, pin_hash = ?, commission_pct = ?, hours = ?, bookable = ?, calendar_id = ?, active = ? WHERE id = ?`,
    b.name ?? cur.name, b.phone !== undefined ? normalizePhone(b.phone) : cur.phone, b.role ?? cur.role,
    b.pin ? hashPin(b.pin) : cur.pin_hash, b.commission_pct ?? cur.commission_pct,
    b.hours !== undefined ? validHours(b.hours) : cur.hours,
    b.bookable === undefined ? cur.bookable : (b.bookable ? 1 : 0), b.calendar_id ?? cur.calendar_id,
    b.active === undefined ? cur.active : (b.active ? 1 : 0), cur.id);
  res.json({ ok: true });
});

app.get('/api/admin/services', auth, admin, (_req, res) => res.json(all('SELECT * FROM services ORDER BY active DESC, id')));

app.post('/api/admin/services', auth, admin, (req, res) => {
  const { name, duration_min, price } = req.body || {};
  if (!name || !(duration_min > 0) || !(price >= 0)) throw new AppError(400, 'Nombre, duración y precio son obligatorios.');
  const { lastInsertRowid } = run('INSERT INTO services (name, duration_min, price) VALUES (?, ?, ?)', String(name).slice(0, 40), Number(duration_min), Number(price));
  res.json({ id: Number(lastInsertRowid) });
});

app.put('/api/admin/services/:id', auth, admin, (req, res) => {
  const s = get('SELECT * FROM services WHERE id = ?', Number(req.params.id));
  if (!s) throw new AppError(404, 'Servicio no encontrado.');
  const b = req.body || {};
  run('UPDATE services SET name = ?, duration_min = ?, price = ?, active = ? WHERE id = ?',
    b.name ?? s.name, Number(b.duration_min ?? s.duration_min), Number(b.price ?? s.price),
    b.active === undefined ? s.active : (b.active ? 1 : 0), s.id);
  res.json({ ok: true });
});

app.get('/api/admin/links', auth, admin, wrap(async (_req, res) => {
  const msg = encodeURIComponent(`Hola, quiero agendar una cita en ${config.shopName}`);
  const whatsapp = config.shopPhone ? `https://wa.me/${config.shopPhone}?text=${msg}` : null;
  const booking = `${config.publicUrl}/reservar?src=google`;
  const qr = (u) => (u ? QRCode.toDataURL(u, { width: 480, margin: 2 }) : null);
  res.json({ whatsapp, booking, qrWhatsapp: await qr(whatsapp), qrBooking: await qr(booking), provider: config.whatsapp.provider });
}));

app.get('/api/admin/stats', auth, admin, (req, res) => res.json(computeStats(Number(req.query.days) || 30)));

app.get('/api/admin/usage', auth, admin, (_req, res) => {
  const d = new Date();
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  res.json({ ...usageSince(monthStart), reminderPaid: config.reminderPaid });
});

// ================= Webhooks de WhatsApp =================

const processAll = (msgs) => msgs.reduce((p, m) => p.then(() => handleIncoming(m)).catch((e) => console.error('mensaje entrante', e)), Promise.resolve());

app.get('/webhook/meta', metaVerify);
app.post('/webhook/meta', (req, res) => {
  if (!metaSignatureOk(req)) return res.sendStatus(401);
  res.sendStatus(200); // Meta exige respuesta rápida
  processAll(parseMeta(req.body));
});

app.post('/webhook/evolution{/:token}', (req, res) => {
  const expected = config.whatsapp.evolution.webhookToken;
  if (expected && req.params.token !== expected) return res.sendStatus(401);
  res.sendStatus(200);
  processAll(parseEvolution(req.body));
});

// ================= Simulador (solo modo mock) =================

if (config.whatsapp.provider === 'mock') {
  app.get('/simulador', page('simulador.html'));
  app.post('/dev/inbound', wrap(async (req, res) => {
    await handleIncoming({ phone: req.body.phone, name: req.body.name, text: req.body.text, payload: req.body.payload });
    res.json({ ok: true });
  }));
  app.get('/dev/messages', (req, res) => {
    const phone = normalizePhone(req.query.phone);
    res.json(phone ? all('SELECT * FROM messages WHERE phone = ? ORDER BY id DESC LIMIT 60', phone).reverse()
      .map((m) => ({ ...m, payload: JSON.parse(m.payload) })) : []);
  });
  // Fuerza el recordatorio de la próxima cita de un teléfono, sin esperar 24 h.
  app.post('/dev/remind', wrap(async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    const a = get(`SELECT a.id FROM appointments a JOIN clients c ON c.id = a.client_id
      WHERE c.phone = ? AND a.status IN ('booked','confirmed') AND a.start_ts > ? ORDER BY a.start_ts LIMIT 1`, phone, Date.now());
    if (!a) throw new AppError(404, 'Ese número no tiene citas próximas.');
    run('UPDATE appointments SET reminder_sent_at = NULL WHERE id = ?', a.id);
    const r = await sendReminder(a.id);
    res.json({ ok: r.ok, billable: r.billable });
  }));
  // Simula que pasaron más de 24 h desde el último mensaje del cliente (ventana cerrada).
  app.post('/dev/expire-window', (req, res) => {
    run('UPDATE clients SET last_inbound_at = ? WHERE phone = ?', Date.now() - 25 * 3_600_000, normalizePhone(req.body.phone));
    res.json({ ok: true });
  });
  app.get('/dev/usage', (_req, res) => res.json(usageSince(0)));
  app.post('/dev/run-reminders', wrap(async (_req, res) => res.json(await runReminders())));
}

app.get('/health', (_req, res) => res.json({ ok: true, provider: config.whatsapp.provider }));

// ================= Errores =================

app.use('/api', (_req, _res, next) => next(new AppError(404, 'No encontrado.')));
app.use((err, _req, res, _next) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.' });
  console.error(err);
  res.status(500).json({ error: 'Error interno.' });
});

export { app };

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve('src/server.js')) {
  app.listen(config.port, () => {
    console.log(`💈 ${config.shopName} en ${config.publicUrl}  ·  WhatsApp: ${config.whatsapp.provider}`);
    if (config.whatsapp.provider === 'mock') console.log(`   Simulador de WhatsApp: ${config.publicUrl}/simulador`);
    console.log(`   Panel: ${config.publicUrl}/panel   ·   Reservas: ${config.publicUrl}/reservar`);
  });
  startReminderLoop();
  process.on('SIGTERM', () => { db.close(); process.exit(0); });
}
