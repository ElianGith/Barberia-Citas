// Datos de prueba para el panel. Uso dentro del contenedor:
//   node scripts/demo-datos.cjs cargar   → inserta clientes y citas de prueba (marcados como DEMO)
//   node scripts/demo-datos.cjs borrar   → elimina todo lo marcado como DEMO
// No envía mensajes de WhatsApp: escribe directo en la base de datos.
process.env.TZ = process.env.TZ || 'America/Mexico_City';
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(process.env.DB_FILE || '/app/data/barberia.db');
const accion = process.argv[2];
const all = (s, ...p) => db.prepare(s).all(...p);
const get = (s, ...p) => db.prepare(s).get(...p);
const run = (s, ...p) => db.prepare(s).run(...p);

if (accion === 'borrar') {
  const ids = all("SELECT id FROM clients WHERE notes = 'DEMO'").map((r) => r.id);
  if (!ids.length) { console.log('No hay datos DEMO.'); process.exit(0); }
  const list = ids.join(',');
  const a = run(`DELETE FROM appointments WHERE client_id IN (${list})`).changes;
  const c = run(`DELETE FROM clients WHERE id IN (${list})`).changes;
  console.log(`Eliminados: ${c} clientes DEMO y ${a} citas.`);
  process.exit(0);
}
if (accion !== 'cargar') { console.log('Uso: node scripts/demo-datos.cjs cargar|borrar'); process.exit(1); }
if (get("SELECT 1 FROM clients WHERE notes = 'DEMO' LIMIT 1")) { console.log('Ya hay datos DEMO. Bórralos primero.'); process.exit(1); }

// Generador pseudoaleatorio con semilla (mismos datos cada vez).
let seed = 20261204;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const NOMBRES = ['Jorge Ramírez', 'Luis Hernández', 'Diego Martínez', 'Andrés López', 'Fernando García', 'Ricardo Torres',
  'Iván Morales', 'Sebastián Cruz', 'Alejandro Reyes', 'Óscar Jiménez', 'Emilio Vargas', 'Mateo Castillo',
  'Daniel Ortiz', 'Bruno Mendoza', 'Hugo Navarro', 'Kevin Salazar', 'Pablo Rojas', 'Tomás Aguilar'];
const now = Date.now();
const clientes = NOMBRES.map((name, i) => {
  const phone = `52461000${String(1000 + i).padStart(4, '0')}`;
  const id = Number(run('INSERT INTO clients (phone, name, notes, created_at) VALUES (?, ?, ?, ?)', phone, name, 'DEMO', now - 60 * 86400000).lastInsertRowid);
  return { id, name };
});
const faltón = clientes.find((c) => c.name === 'Ricardo Torres');
const conUnaFalta = clientes.filter((c) => ['Kevin Salazar', 'Hugo Navarro', 'Pablo Rojas'].includes(c.name));
const normales = clientes.filter((c) => c !== faltón);

const barberos = all('SELECT id, name, commission_pct, hours FROM barbers WHERE active = 1 AND bookable = 1');
const servicios = all('SELECT id, name, duration_min, price FROM services WHERE active = 1');
const ocupado = (bid, s, e) => get(`SELECT 1 FROM appointments WHERE barber_id = ? AND status IN ('booked','confirmed','completed')
  AND start_ts < ? AND end_ts > ? LIMIT 1`, bid, e, s) || get('SELECT 1 FROM blocks WHERE barber_id = ? AND start_ts < ? AND end_ts > ? LIMIT 1', bid, e, s);

const ins = db.prepare(`INSERT INTO appointments (client_id, barber_id, service_id, start_ts, end_ts, status, price, commission_pct, source, confirmed_at, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const cuenta = { completed: 0, booked: 0, confirmed: 0, no_show: 0, cancelled: 0 };
const faltas = new Map();
let faltasForzadas = [faltón, ...conUnaFalta, faltón]; // se asignan en días pasados

db.exec('BEGIN');
for (let off = -21; off <= 6; off++) {
  const base = new Date(); base.setHours(0, 0, 0, 0); base.setDate(base.getDate() + off);
  const wd = base.getDay();
  for (const b of barberos) {
    const win = JSON.parse(b.hours || '{}')[wd];
    if (!win) continue;
    for (const [o, c] of win) {
      const [oh, om] = o.split(':').map(Number); const [ch, cm] = c.split(':').map(Number);
      let t = new Date(base).setHours(oh, om); const close = new Date(base).setHours(ch, cm);
      const ocupacion = off < 0 ? 0.55 : off === 0 ? 0.6 : 0.3;
      while (t < close) {
        const sv = pick(servicios);
        const dur = sv.duration_min * 60000;
        const end = t + dur;
        if (end > close) break;
        if (rnd() < ocupacion && !ocupado(b.id, t, end)) {
          let status; let source = 'web'; let client = pick(normales);
          if (end < now) {
            if (faltasForzadas.length && off < -2 && rnd() < 0.08) { client = faltasForzadas.shift(); status = 'no_show'; }
            else if (off === 0) status = rnd() < 0.5 ? 'booked' : 'confirmed'; // hoy por la mañana: sin marcar, para practicar
            else { const r = rnd(); status = r < 0.92 ? 'completed' : 'cancelled'; if (status === 'completed' && rnd() < 0.12) source = 'walkin'; }
          } else status = rnd() < 0.6 ? 'booked' : 'confirmed';
          if (status === 'no_show') faltas.set(client.id, (faltas.get(client.id) || 0) + 1);
          const created = Math.min(now - 60000, t - Math.floor(rnd() * 72 + 2) * 3600000);
          ins.run(client.id, b.id, sv.id, t, end, status, sv.price, b.commission_pct, source,
            status === 'confirmed' ? Math.min(now - 60000, t - 20 * 3600000) : null, source === 'walkin' ? t : created);
          cuenta[status] += 1;
          t = Math.ceil(end / (30 * 60000)) * 30 * 60000; // siguiente media hora libre
        } else t += 30 * 60000;
      }
    }
  }
}
// Faltas y lista negra (2 faltas = bloqueado), igual que hace el sistema.
const limite = Number(process.env.NO_SHOW_LIMIT || 2);
for (const [id, n] of faltas) run('UPDATE clients SET no_shows = ?, blacklisted = ? WHERE id = ?', n, n >= limite ? 1 : 0, id);
db.exec('COMMIT');

console.log(`Clientes DEMO: ${clientes.length}`);
console.log('Citas:', JSON.stringify(cuenta));
console.log('En lista negra:', all("SELECT name FROM clients WHERE notes='DEMO' AND blacklisted=1").map((r) => r.name).join(', ') || 'ninguno');
