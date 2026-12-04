// Prueba de punta a punta en modo simulado, con una base de datos temporal.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'barberia-'));
process.env.DB_FILE = path.join(tmp, 'test.db');
process.env.WHATSAPP_PROVIDER = 'mock';
process.env.ADMIN_PIN = '9999';
process.env.NO_SHOW_LIMIT = '2';
process.env.SHOP_PHONE = '525500000000';

const { app } = await import('../src/server.js');
const { db, get, run } = await import('../src/db.js');
const { runReminders, planReminder } = await import('../src/reminders.js');
const { dateStr, addDays } = await import('../src/time.js');

let server; let base;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const json = async (url, opts = {}) => {
  const res = await fetch(base + url, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, body: opts.body && JSON.stringify(opts.body) });
  return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
};
const inbound = (phone, body) => json('/dev/inbound', { method: 'POST', body: { phone, name: 'Juan', ...body } });
const lastOut = (phone) => JSON.parse(get(`SELECT payload FROM messages WHERE phone = ? AND direction = 'out' ORDER BY id DESC LIMIT 1`, phone).payload);
const login = async (pin) => (await json('/api/auth/login', { method: 'POST', body: { pin } })).headers.get('set-cookie').split(';')[0];

// Próximo día laborable (lunes a viernes) al menos 2 días adelante.
function nextWeekday(offset = 2) {
  let d = addDays(dateStr(), offset);
  while ([0, 6].includes(new Date(`${d}T12:00`).getDay())) d = addDays(d, 1);
  return d;
}

const PHONE = '5215512345678';
const NORM = '525512345678';

test('flujo completo: saludo → reserva → recordatorio → confirmar', async () => {
  await inbound(PHONE, { text: 'Hola' });
  const link = lastOut(NORM);
  assert.equal(link.kind, 'link');
  const t = new URL(link.url).searchParams.get('t');

  const info = await json(`/api/public/info?t=${encodeURIComponent(t)}`);
  assert.equal(info.data.session.name, 'Juan');
  assert.equal(info.data.barbers.length, 2);

  const date = nextWeekday();
  const slots = await json(`/api/public/slots?service=1&barber=any&date=${date}`);
  assert.equal(slots.data[0].time, '10:00');
  assert.equal(slots.data[0].barberIds.length, 2);

  const book = await json('/api/public/book', { method: 'POST', body: { t, name: 'Juan', serviceId: 1, barberId: 2, date, time: '10:00' } });
  assert.equal(book.status, 200, JSON.stringify(book.data));
  assert.equal(book.data.barber, 'Carlos');

  // El horario de Carlos ya no está libre, pero sí el de Miguel.
  const after = await json(`/api/public/slots?service=1&barber=any&date=${date}`);
  assert.deepEqual(after.data[0].barberIds, [3]);

  // Doble reserva rechazada.
  const dup = await json('/api/public/book', { method: 'POST', body: { t, name: 'Juan', serviceId: 1, barberId: 2, date, time: '11:00' } });
  assert.equal(dup.status, 409);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lastOut(NORM).kind, 'menu'); // confirmación con [Reagendar] [Cancelar]

  // Recordatorio: simulamos que faltan 23 h.
  const appt = get('SELECT * FROM appointments WHERE id = ?', book.data.id);
  run('UPDATE appointments SET created_at = ? WHERE id = ?', appt.created_at - 3 * 86_400_000, appt.id);
  // A 23 h de la cita la ventana de Juan ya cerró → plantilla pagada.
  assert.deepEqual(await runReminders(appt.start_ts - 23 * 3_600_000), { free: 0, paid: 1 });
  assert.deepEqual(await runReminders(appt.start_ts - 23 * 3_600_000), { free: 0, paid: 0 }, 'no duplica recordatorios');
  const rem = lastOut(NORM);
  assert.deepEqual(rem.options.map((o) => o.title), ['Confirmar', 'Reagendar']);

  // El cliente responde "1" (Confirmar) por texto.
  await inbound(PHONE, { text: '1' });
  assert.equal(get('SELECT status FROM appointments WHERE id = ?', appt.id).status, 'confirmed');
});

test('reagendar desde el botón cancela la cita anterior', async () => {
  const appt = get(`SELECT id, start_ts FROM appointments WHERE status = 'confirmed'`);
  await inbound(PHONE, { payload: `RESCHEDULE:${appt.id}` });
  const t = new URL(lastOut(NORM).url).searchParams.get('t');
  const info = await json(`/api/public/info?t=${encodeURIComponent(t)}`);
  assert.equal(info.data.session.reschedule.id, appt.id);
  const date = nextWeekday(3);
  const r = await json('/api/public/book', { method: 'POST', body: { t, name: 'Juan', serviceId: 2, barberId: 'any', date, time: '12:00' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(get('SELECT status FROM appointments WHERE id = ?', appt.id).status, 'rescheduled');
});

test('bloqueo personal elimina horarios disponibles', async () => {
  const cookie = await login('1111'); // Carlos
  const date = nextWeekday(4);
  const r = await json('/api/panel/blocks', { method: 'POST', headers: { cookie }, body: { date, from: '10:00', to: '12:00' } });
  assert.equal(r.status, 200);
  const slots = await json(`/api/public/slots?service=1&barber=2&date=${date}`);
  assert.equal(slots.data[0].time, '12:00');
});

test('inasistencias → lista negra, y comisiones solo de atendidos', async () => {
  const admin = await login('9999');
  const carlos = await login('1111');
  const date = nextWeekday(5);
  const P = '525511112222';
  const ids = [];
  for (const time of ['10:00', '11:00']) {
    const r = await json('/api/public/book', { method: 'POST', body: { phone: P, name: 'Faltón', serviceId: 1, barberId: 2, date, time } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    ids.push(r.data.id);
    // Para permitir la segunda reserva, la primera se marca antes como no asistió.
    const s = await json(`/api/panel/appointments/${r.data.id}/status`, { method: 'POST', headers: { cookie: carlos }, body: { status: 'no_show' } });
    assert.equal(s.status, 200);
  }
  const c = get('SELECT * FROM clients WHERE phone = ?', P);
  assert.equal(c.no_shows, 2);
  assert.equal(c.blacklisted, 1);

  const blocked = await json('/api/public/book', { method: 'POST', body: { phone: P, name: 'Faltón', serviceId: 1, barberId: 2, date, time: '13:00' } });
  assert.equal(blocked.status, 403);
  await inbound(P, { text: 'hola' });
  assert.match(lastOut(P).text, /inasistencias/);

  // Miguel no puede tocar citas de Carlos.
  const miguel = await login('2222');
  const forbidden = await json(`/api/panel/appointments/${ids[0]}/status`, { method: 'POST', headers: { cookie: miguel }, body: { status: 'completed' } });
  assert.equal(forbidden.status, 404);

  // Comisiones: un cliente sin cita atendido por Carlos (150 al 50 %).
  await json('/api/panel/walkin', { method: 'POST', headers: { cookie: carlos }, body: { serviceId: 1 } });
  const e = await json(`/api/panel/earnings?period=day&date=${dateStr()}`, { headers: { cookie: admin } });
  const row = e.data.rows.find((x) => x.name === 'Carlos');
  assert.equal(row.services, 1);
  assert.equal(row.sales, 150);
  assert.equal(row.commission, 75);

  const own = await json(`/api/panel/earnings?period=week&date=${dateStr()}`, { headers: { cookie: miguel } });
  assert.deepEqual(own.data.rows.map((x) => x.name), ['Miguel'], 'un barbero solo ve lo suyo');

  const list = await json('/api/admin/clients?filter=blacklist', { headers: { cookie: admin } });
  assert.equal(list.data.length, 1);
  assert.equal((await json('/api/admin/clients', { headers: { cookie: carlos } })).status, 403);
});

test('webhooks: Meta y Evolution se interpretan igual', async () => {
  const { parseMeta, parseEvolution } = await import('../src/bot.js');
  const meta = parseMeta({ entry: [{ changes: [{ value: {
    contacts: [{ wa_id: '5215599998888', profile: { name: 'Ana' } }],
    messages: [{ from: '5215599998888', type: 'button', button: { payload: 'CONFIRM:7', text: 'Confirmar' } }],
  } }] }] });
  assert.deepEqual(meta, [{ phone: '5215599998888', name: 'Ana', text: undefined, payload: 'CONFIRM:7' }]);
  const evo = parseEvolution({ event: 'messages.upsert', data: {
    key: { remoteJid: '5215599998888@s.whatsapp.net', fromMe: false }, pushName: 'Ana', message: { conversation: 'Hola' },
  } });
  assert.equal(evo[0].text, 'Hola');
  assert.equal(parseEvolution({ event: 'messages.upsert', data: { key: { remoteJid: 'x@s.whatsapp.net', fromMe: true } } }).length, 0);
});

test('ahorro: planificador de recordatorios', () => {
  const H = 3_600_000;
  const now = Date.parse('2026-12-07T12:00:00');
  const base = { createdAt: now - 72 * H, confirmedAt: null, now, provider: 'meta' };
  // Cita en 20 h y el cliente escribió hace 2 h → gratis.
  assert.equal(planReminder({ ...base, start: now + 20 * H, windowEnd: now + 22 * H }), 'free');
  // Cita en 20 h, ventana cerrada → pagado.
  assert.equal(planReminder({ ...base, start: now + 20 * H, windowEnd: now - H }), 'paid');
  // Cita en 40 h, ventana cierra en 30 min (antes de la hora ideal) → se adelanta gratis.
  assert.equal(planReminder({ ...base, start: now + 40 * H, windowEnd: now + 0.5 * H }), 'free');
  // Cita en 40 h, ventana cierra en 5 h → esperar al último momento gratis.
  assert.equal(planReminder({ ...base, start: now + 40 * H, windowEnd: now + 5 * H }), 'wait');
  // Cita en 5 días: no se adelanta tanto, se espera a la hora ideal.
  assert.equal(planReminder({ ...base, start: now + 120 * H, windowEnd: now + 0.5 * H }), 'wait');
  // Ya confirmó ayer → no hace falta recordar.
  assert.equal(planReminder({ ...base, start: now + 20 * H, windowEnd: 0, confirmedAt: now - 20 * H }), 'skip');
  // Reservó solo 5 h antes de la cita → la confirmación basta.
  assert.equal(planReminder({ ...base, createdAt: now - 2 * H, start: now + 3 * H, windowEnd: 0 }), 'skip');
  // Reservó para mañana (18 h antes): no se manda enseguida, sino 3 h antes de la cita.
  assert.equal(planReminder({ ...base, createdAt: now, start: now + 18 * H, windowEnd: now + 24 * H }), 'wait');
  assert.equal(planReminder({ ...base, createdAt: now - 15 * H, start: now + 3 * H, windowEnd: now + 9 * H }), 'free');
  // Evolution: siempre gratis.
  assert.equal(planReminder({ ...base, start: now + 20 * H, windowEnd: 0, provider: 'evolution' }), 'free');
});

test('ahorro: reserva desde Google Maps no paga confirmación y pide escribir por WhatsApp', async () => {
  const P = '525533334444';
  const before = get('SELECT COUNT(*) AS n FROM messages').n;
  const r = await json('/api/public/book', { method: 'POST', body: { phone: '5533334444', name: 'Ana', serviceId: 1, barberId: 3, date: nextWeekday(6), time: '15:00' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.whatsappConfirm, /^https:\/\/wa\.me\/525500000000\?text=/);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(get('SELECT COUNT(*) AS n FROM messages').n, before, 'no se envió ni se intentó nada');

  // La clienta escribe (abre la ventana gratis) → recibe su cita con botones, sin costo.
  await inbound(P, { text: 'Hola, acabo de agendar mi cita' });
  const m = lastOut(P);
  assert.equal(m.kind, 'menu');
  assert.deepEqual(m.options.map((o) => o.title), ['Confirmar', 'Reagendar', 'Cancelar cita']);
  assert.equal(get(`SELECT SUM(billable) AS b FROM messages WHERE phone = ?`, P).b, 0);
});

test('ahorro: con la ventana cerrada no se intentan mensajes libres', async () => {
  const wa = await import('../src/whatsapp.js');
  const P = '525533334444';
  run('UPDATE clients SET last_inbound_at = ? WHERE phone = ?', Date.now() - 25 * 3_600_000, P);
  const t = await wa.sendText(P, 'hola');
  assert.equal(t.ok, false);
  const tpl = await wa.sendTemplate(P, 'recordatorio_cita', ['a'], 'cuerpo', [{ id: 'X', title: 'X' }]);
  assert.equal(tpl.ok, true);
  assert.equal(tpl.billable, true);
  const u = wa.usageSince(0);
  assert.ok(u.paid >= 1 && u.failed >= 1);
});
