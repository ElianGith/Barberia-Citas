// Google Calendar (opcional) mediante una cuenta de servicio. Sin configuración, no hace nada.
// Pasos en el README: crear cuenta de servicio, descargar JSON y compartir el calendario con su email.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from './config.js';

let creds = null;
let cached = { token: null, exp: 0 };

function loadCreds() {
  if (creds !== null) return creds;
  const file = config.google.serviceAccountFile;
  creds = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : false;
  if (file && !creds) console.warn(`[Google Calendar] No se encontró ${file}; integración desactivada.`);
  return creds;
}

async function accessToken() {
  if (cached.token && cached.exp > Date.now() + 60_000) return cached.token;
  const c = loadCreds();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
    iss: c.client_email, scope: 'https://www.googleapis.com/auth/calendar',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(c.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`token: ${JSON.stringify(data)}`);
  cached = { token: data.access_token, exp: Date.now() + data.expires_in * 1000 };
  return cached.token;
}

const calendarFor = (barber) => barber?.calendar_id || config.google.calendarId;

export const gcalEnabled = (barber) => Boolean(loadCreds() && calendarFor(barber));

export async function createEvent(barber, { summary, description, start, end }) {
  if (!gcalEnabled(barber)) return null;
  try {
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarFor(barber))}/events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary, description,
        start: { dateTime: new Date(start).toISOString(), timeZone: config.tz },
        end: { dateTime: new Date(end).toISOString(), timeZone: config.tz },
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(data.error || data));
    return data.id;
  } catch (e) {
    console.error('[Google Calendar] no se pudo crear el evento:', e.message);
    return null;
  }
}

export async function deleteEvent(barber, eventId) {
  if (!eventId || !gcalEnabled(barber)) return;
  try {
    await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarFor(barber))}/events/${eventId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await accessToken()}` },
    });
  } catch (e) {
    console.error('[Google Calendar] no se pudo borrar el evento:', e.message);
  }
}
