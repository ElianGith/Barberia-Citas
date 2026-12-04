import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { hashPin } from './security.js';

fs.mkdirSync(path.dirname(path.resolve(config.dbFile)), { recursive: true });

export const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS barbers (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  phone          TEXT,
  role           TEXT NOT NULL DEFAULT 'barber',   -- barber | admin
  pin_hash       TEXT,
  commission_pct REAL NOT NULL DEFAULT 50,
  hours          TEXT NOT NULL DEFAULT '{}',        -- {"1":[["10:00","20:00"]], ...} 0=domingo
  bookable       INTEGER NOT NULL DEFAULT 1,
  calendar_id    TEXT,
  active         INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS services (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  price        REAL NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS clients (
  id          INTEGER PRIMARY KEY,
  phone       TEXT UNIQUE,
  name        TEXT,
  no_shows    INTEGER NOT NULL DEFAULT 0,
  blacklisted INTEGER NOT NULL DEFAULT 0,
  notes       TEXT,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS appointments (
  id               INTEGER PRIMARY KEY,
  client_id        INTEGER NOT NULL REFERENCES clients(id),
  barber_id        INTEGER NOT NULL REFERENCES barbers(id),
  service_id       INTEGER NOT NULL REFERENCES services(id),
  start_ts         INTEGER NOT NULL,
  end_ts           INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'booked', -- booked | confirmed | completed | no_show | cancelled | rescheduled
  price            REAL NOT NULL,
  commission_pct   REAL NOT NULL,
  source           TEXT NOT NULL DEFAULT 'web',    -- web | walkin
  reminder_sent_at INTEGER,
  confirmed_at     INTEGER,
  gcal_event_id    TEXT,
  rescheduled_from INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appt_barber_start ON appointments(barber_id, start_ts);
CREATE INDEX IF NOT EXISTS idx_appt_status_start ON appointments(status, start_ts);
CREATE TABLE IF NOT EXISTS blocks (
  id        INTEGER PRIMARY KEY,
  barber_id INTEGER NOT NULL REFERENCES barbers(id),
  start_ts  INTEGER NOT NULL,
  end_ts    INTEGER NOT NULL,
  reason    TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY,
  direction  TEXT NOT NULL,   -- in | out
  phone      TEXT NOT NULL,
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone, id);
-- Último menú numerado enviado a cada cliente ("responde 1 o 2")
CREATE TABLE IF NOT EXISTS menus (
  phone      TEXT PRIMARY KEY,
  options    TEXT NOT NULL,   -- ["CONFIRM:5","RESCHEDULE:5"]
  updated_at INTEGER NOT NULL
);
`);

export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Migraciones: columnas agregadas después de la primera versión.
function addColumn(table, column, def) {
  if (!all(`PRAGMA table_info(${table})`).some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
}
addColumn('clients', 'last_inbound_at', 'INTEGER');            // último mensaje del cliente → ventana gratuita de 24 h
addColumn('messages', 'billable', 'INTEGER NOT NULL DEFAULT 0'); // 1 = Meta lo cobra (plantilla fuera de ventana)
addColumn('messages', 'ok', 'INTEGER NOT NULL DEFAULT 1');       // 0 = no se pudo enviar

// Datos iniciales para arrancar (se editan desde el panel de administración).
if (!get('SELECT id FROM barbers LIMIT 1')) {
  const week = JSON.stringify({
    1: [['10:00', '20:00']], 2: [['10:00', '20:00']], 3: [['10:00', '20:00']],
    4: [['10:00', '20:00']], 5: [['10:00', '20:00']], 6: [['10:00', '18:00']],
  });
  // En producción los barberos de ejemplo reciben PIN aleatorios (se muestran una vez en el log).
  const prod = process.env.NODE_ENV === 'production';
  const rnd = () => String(Math.floor(1000 + Math.random() * 9000));
  const pins = prod ? [rnd(), rnd()] : ['1111', '2222'];
  while (prod && (pins[0] === pins[1] || pins.includes(config.adminPin))) pins[1] = rnd();
  run(`INSERT INTO barbers (name, role, pin_hash, commission_pct, hours, bookable) VALUES (?, 'admin', ?, 0, '{}', 0)`,
    'Administrador', hashPin(config.adminPin));
  run(`INSERT INTO barbers (name, role, pin_hash, commission_pct, hours) VALUES (?, 'barber', ?, 50, ?)`, 'Carlos', hashPin(pins[0]), week);
  run(`INSERT INTO barbers (name, role, pin_hash, commission_pct, hours) VALUES (?, 'barber', ?, 50, ?)`, 'Miguel', hashPin(pins[1]), week);
  run(`INSERT INTO services (name, duration_min, price) VALUES ('Corte de cabello', 30, 150), ('Corte + barba', 45, 220), ('Arreglo de barba', 20, 100)`);
  console.log(`Datos iniciales creados. PIN admin: ${prod ? '(el de ADMIN_PIN)' : config.adminPin} · Carlos: ${pins[0]} · Miguel: ${pins[1]}`);
}
