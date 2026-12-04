// Configuración central. Se carga primero para fijar la zona horaria del proceso.
import fs from 'node:fs';
import path from 'node:path';

const envFile = path.resolve('.env');
// Las pruebas (node --test) no leen el .env real.
if (fs.existsSync(envFile) && !process.env.NODE_TEST_CONTEXT) process.loadEnvFile(envFile);

const env = process.env;

// Todas las fechas "locales" del servidor usan la zona horaria de la barbería.
process.env.TZ = env.TZ || 'America/Mexico_City';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

const provider = (env.WHATSAPP_PROVIDER || 'mock').toLowerCase(); // mock | evolution | meta

export const config = {
  port: num(env.PORT, 3000),
  publicUrl: (env.PUBLIC_URL || `http://localhost:${num(env.PORT, 3000)}`).replace(/\/$/, ''),
  shopName: env.SHOP_NAME || 'Mi Barbería',
  shopAddress: env.SHOP_ADDRESS || '',
  shopPhone: env.SHOP_PHONE || '', // número de WhatsApp del negocio, solo dígitos con lada (ej. 5215512345678)
  shopContactPhone: env.SHOP_CONTACT_PHONE || '', // teléfono para llamar (se muestra a clientes en lista negra)
  shopMapsUrl: env.SHOP_MAPS_URL || '',
  shopTagline: env.SHOP_TAGLINE || '',
  shopLogo: env.SHOP_LOGO || '/logo.png',
  tz: process.env.TZ,
  secret: env.APP_SECRET || 'cambia-esto-en-produccion',
  adminPin: env.ADMIN_PIN || '1234',
  dbFile: env.DB_FILE || 'data/barberia.db',
  currency: env.CURRENCY_SYMBOL || '$',
  countryCode: env.DEFAULT_COUNTRY_CODE || '52',

  // Reglas del negocio
  slotStepMin: num(env.SLOT_STEP_MIN, 30),
  minLeadMin: num(env.MIN_LEAD_MIN, 30),
  bookingDays: num(env.BOOKING_DAYS, 14),
  reminderHours: num(env.REMINDER_HOURS, 24),
  noShowLimit: num(env.NO_SHOW_LIMIT, 2),

  // Ahorro con la API de Meta (ver README → "Cómo se ahorra")
  // Si la ventana gratuita de 24 h cierra antes de la hora ideal del recordatorio, se adelanta
  // hasta este máximo de horas antes de la cita para enviarlo gratis.
  earlyReminderMaxHours: num(env.EARLY_REMINDER_MAX_HOURS, 48),
  // on = si no hay forma gratis, se manda la plantilla pagada; off = no se envía (costo cero garantizado)
  reminderPaid: (env.REMINDER_PAID || 'on').toLowerCase() !== 'off',
  // Precio estimado por plantilla de utilidad en USD (consulta la tabla de Meta para tu país)
  utilityPriceUsd: num(env.META_UTILITY_PRICE_USD, 0.01),

  whatsapp: {
    provider,
    // Meta Cloud API (oficial)
    meta: {
      token: env.META_TOKEN || '',
      phoneNumberId: env.META_PHONE_NUMBER_ID || '',
      verifyToken: env.META_VERIFY_TOKEN || '',
      appSecret: env.META_APP_SECRET || '',
      apiVersion: env.META_API_VERSION || 'v25.0',
      reminderTemplate: env.META_REMINDER_TEMPLATE || 'recordatorio_cita',
      confirmTemplate: env.META_CONFIRM_TEMPLATE || '',
      templateLang: env.META_TEMPLATE_LANG || 'es_MX',
    },
    // Evolution API (no oficial, autoalojada en el VPS)
    evolution: {
      url: (env.EVOLUTION_URL || 'http://localhost:8080').replace(/\/$/, ''),
      apiKey: env.EVOLUTION_API_KEY || '',
      instance: env.EVOLUTION_INSTANCE || 'barberia',
      webhookToken: env.EVOLUTION_WEBHOOK_TOKEN || '',
    },
  },

  google: {
    serviceAccountFile: env.GOOGLE_SERVICE_ACCOUNT_FILE || '',
    calendarId: env.GOOGLE_CALENDAR_ID || '',
  },
};

if (!['mock', 'evolution', 'meta'].includes(provider)) {
  throw new Error(`WHATSAPP_PROVIDER inválido: "${provider}". Usa mock, evolution o meta.`);
}
if (config.secret === 'cambia-esto-en-produccion' && provider !== 'mock') {
  console.warn('⚠️  APP_SECRET no está configurado. Define uno largo y aleatorio en .env');
}
