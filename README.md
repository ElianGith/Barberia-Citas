# 💈 Agenda de citas por WhatsApp para barbería

Sistema para una barbería con varios barberos:

| Función | Cómo funciona |
|---|---|
| **Reserva por WhatsApp** | El cliente escanea el QR o abre el enlace `wa.me` y escribe "Hola". El bot le responde con su **enlace personal de reserva**: ya conoce su número y solo elige servicio, barbero, día y hora. |
| **Confirmación** | Al reservar recibe la confirmación por WhatsApp con las opciones **Reagendar / Cancelar**. |
| **Recordatorio 24 h antes** | Mensaje automático con **[Confirmar] / [Reagendar]**. Con la API de Meta son botones; con Evolution el cliente responde **1** o **2**. |
| **Comisiones** | Pestaña *Ganancias*: ventas y comisión de cada barbero por día, semana o mes. Solo cuentan los servicios marcados como **Atendido**, incluidos los clientes sin cita. |
| **Lista negra** | El barbero marca **No asistió**. Al llegar a `NO_SHOW_LIMIT` faltas (2 por defecto), el cliente ya no puede reservar en línea y el bot le pide comunicarse directamente. El administrador puede desbloquearlo. |
| **Panel móvil** | `/panel` con PIN: agenda del día, botones *Atendido / No asistió / Cancelar*, bloqueo de horarios con un toque (*Próxima hora*, *Resto de hoy*, *Día libre*). Cada barbero solo ve lo suyo y el administrador ve todo. |
| **Google Maps** | Enlace de reservas listo para el Perfil de Empresa de Google, con su QR. |
| **Google Calendar** | Opcional: cada cita crea un evento en el calendario del barbero (o en uno general). |

---

## 1. Probarlo en tu computadora (sin WhatsApp real)

Requisito: [Node.js 22.13 o superior](https://nodejs.org).

```bash
npm install
npm start
```

Después abre:

- **http://localhost:3000/simulador**: un "teléfono" de prueba. Escribe `Hola` y sigue el flujo completo; con **⏰ Forzar recordatorio** ves el mensaje de 24 h sin esperar.
- **http://localhost:3000/panel**: PIN de administrador **1234**, Carlos **1111**, Miguel **2222**.

Barberos, horarios, comisiones y servicios de ejemplo se cambian en **Panel → Ajustes**. Cambia también los PIN.

Pruebas automáticas: `npm test`.

---

## 2. Elegir cómo conectar WhatsApp

Hostinger **no ofrece** una API de WhatsApp; lo que ofrece es el servidor (VPS) donde corre todo. Hay dos caminos, y el sistema soporta ambos: se cambia con `WHATSAPP_PROVIDER` en `.env`, sin tocar código.

| | **Evolution API** (`evolution`) | **API oficial de Meta** (`meta`) |
|---|---|---|
| Costo de mensajes | Gratis | Responder a quien te escribe es gratis. Los **recordatorios** se cobran por mensaje como plantilla "de utilidad": del orden de **1 centavo de dólar** cada uno (revisa la [tabla vigente de Meta](https://developers.facebook.com/docs/whatsapp/pricing) para tu país). Con 300 citas al mes son unos pocos dólares. |
| Cómo se conecta | Escaneas un QR con el WhatsApp de la barbería, como WhatsApp Web | Cuenta de Meta Business verificada y un número dedicado |
| Botones | No: el cliente responde **1** / **2** | Botones reales [Confirmar] [Reagendar] |
| **Riesgo** | ⚠️ **No es oficial y va contra los términos de WhatsApp.** El número **puede ser bloqueado**, sobre todo si es nuevo o manda muchos mensajes a gente que no lo tiene guardado. | Ninguno, es el método oficial |
| Recomendado para | Empezar sin gastar en mensajes y validar la idea | Operación estable a largo plazo |

**Sugerencia:** si empiezan con Evolution, usen un número que no sea el principal del negocio y mantengan el volumen bajo. Este sistema solo envía mensajes a clientes que escribieron primero o que reservaron, lo que reduce el riesgo pero no lo elimina. Si el número se bloquea o el negocio crece, se cambia a Meta en minutos.

> **¿Y n8n?** n8n es una herramienta de automatización, no un proveedor de WhatsApp: aun con n8n se necesita Evolution o Meta debajo. Este sistema ya incluye toda la lógica (reservas, recordatorios, lista negra), así que **n8n no es necesario**. Si más adelante quieren automatizaciones extra (reporte semanal por correo, exportar a Google Sheets), n8n puede correr en el mismo VPS.

---

## 2b. Cómo se ahorra con la API de Meta

Meta solo cobra cuando **la barbería escribe primero** a alguien que no le ha escrito en las últimas 24 h. El sistema está diseñado para casi nunca caer en ese caso:

| Mensaje | ¿Cómo queda gratis? |
|---|---|
| Respuesta al "Hola" del cliente, enlace, confirmación | Siempre gratis: el cliente acaba de escribir. |
| Reserva desde Google Maps (sin chat previo) | **No** se manda una plantilla pagada. La página muestra el botón **"Recibir confirmación por WhatsApp"**: el cliente manda un mensaje ya escrito, eso abre la ventana gratis y el bot le responde con su cita y los botones. |
| Recordatorio | Si la ventana sigue abierta a la hora del recordatorio → gratis. Si va a cerrarse antes, **se adelanta** y se envía justo antes de que cierre (hasta `EARLY_REMINDER_MAX_HOURS` antes de la cita). |
| Recordatorio cuando el cliente confirmó en los últimos 2 días o reservó con menos de 6 h | No se envía: no hace falta. |
| Recordatorio sin ventana abierta (reservó con varios días de anticipación) | **Único caso pagado** (≈ 1 centavo de dólar). Con `REMINDER_PAID=off` no se envía y el costo es **cero garantizado**. |
| Cancelación hecha por la barbería con la ventana cerrada | No se paga: el panel avisa para que el barbero escriba al cliente desde su propio WhatsApp. |

En **Panel → Ajustes → WhatsApp este mes** ves cuántos mensajes fueron gratis, cuántos pagados y el costo estimado.

En el **simulador** puedes reproducir todo esto: el botón **⏳ Pasar 24 h** cierra la ventana del cliente; después de eso, los mensajes que Meta rechazaría aparecen como *NO ENVIADO* y los que se cobrarían, como *💰 PAGADO*.

## 3. Publicarlo en un VPS de Hostinger

Necesitas un **VPS** (el plan KVM 1 alcanza) y un dominio o subdominio, por ejemplo `citas.mibarberia.com`. El hosting compartido no sirve, porque la app debe quedar corriendo siempre para enviar recordatorios.

1. En hPanel crea el VPS con la plantilla **Ubuntu 24.04 with Docker**.
2. En la zona DNS de tu dominio crea un registro **A** `citas` → IP del VPS.
3. Sube el proyecto al VPS (con `git clone` o arrastrando la carpeta por SFTP, **sin** `node_modules` ni `data`).
4. Configura las variables:
   ```bash
   cp .env.example .env               # datos de la barbería y del proveedor de WhatsApp
   cp deploy/.env.example deploy/.env # dominio y claves de Docker
   nano .env                          # PUBLIC_URL=https://citas.mibarberia.com, APP_SECRET, ADMIN_PIN, SHOP_PHONE...
   nano deploy/.env
   ```
   Para generar claves aleatorias: `openssl rand -hex 32`.
5. Arranca:
   ```bash
   cd deploy
   docker compose up -d --build                       # con Meta o en modo simulado
   docker compose --profile evolution up -d --build   # con Evolution API
   ```
   Caddy obtiene el certificado HTTPS automáticamente. Abre `https://citas.mibarberia.com/panel`.

**Respaldos:** la base de datos vive en el volumen `app-data`. Para respaldarla:
`docker compose cp app:/app/data/barberia.db ./respaldo-$(date +%F).db`

### 3a. Conectar Evolution API (opción gratis)

En `.env` de la app:
```
WHATSAPP_PROVIDER=evolution
EVOLUTION_URL=http://evolution:8080
EVOLUTION_API_KEY=   (la misma que en deploy/.env)
EVOLUTION_INSTANCE=barberia
EVOLUTION_WEBHOOK_TOKEN=   (la misma que en deploy/.env)
```
Por seguridad, el panel de Evolution no está expuesto a internet. Para abrirlo desde tu computadora:
```bash
ssh -L 8080:localhost:8080 root@IP-DEL-VPS
```
Luego entra a **http://localhost:8080/manager**, inicia sesión con tu `EVOLUTION_API_KEY`, crea una instancia llamada **barberia** (Baileys) y escanea el QR con el WhatsApp de la barbería (*Dispositivos vinculados → Vincular dispositivo*). El webhook ya queda configurado por `docker-compose.yml`: los mensajes entrantes llegan a la app solos.

Reinicia la app: `docker compose restart app`. Manda "Hola" al número desde otro teléfono para probar.

### 3b. Conectar la API oficial de Meta

> **Primero pruébalo gratis con el número de prueba de Meta.** Al agregar WhatsApp a tu app, Meta te da un número de prueba que puede escribir a hasta 5 números verificados, sin costo y sin verificar la empresa. Puedes probarlo desde tu computadora antes de tener VPS: con `npx cloudflared tunnel --url http://localhost:3000` obtienes una URL `https://….trycloudflare.com` temporal. Úsala como `PUBLIC_URL` y como URL del webhook (`…/webhook/meta`).

1. En [developers.facebook.com](https://developers.facebook.com) crea una app de tipo **Business** y agrega el producto **WhatsApp**. Registra el número (debe ser un número que **no** esté en uso en la app de WhatsApp).
2. Crea un **token de sistema permanente** (Business Settings → System users) con permiso `whatsapp_business_messaging`.
3. Webhook: URL `https://citas.mibarberia.com/webhook/meta`, token de verificación = `META_VERIFY_TOKEN`, suscríbete al campo **messages**.
4. Crea y envía a aprobación la plantilla **`recordatorio_cita`** (categoría *Utilidad*, idioma Español (MEX)):
   ```
   Hola {{1}}, te recordamos tu cita en la barbería:
   💈 {{2}}
   📅 {{3}}
   🕒 {{4}} h
   👤 Barbero: {{5}}

   ¿Nos confirmas tu asistencia?
   ```
   con dos botones de **respuesta rápida**: `Confirmar` y `Reagendar` (en ese orden).
5. *(Opcional, no recomendado si quieres ahorrar)* Una plantilla `confirmacion_cita` con el mismo cuerpo y botones `Reagendar` / `Cancelar cita`. Se usa cuando alguien reserva desde Google Maps sin haber escrito antes por WhatsApp, porque Meta no deja mandar mensajes libres a quien no te escribió en las últimas 24 h. Ponla en `META_CONFIRM_TEMPLATE`.
6. En `.env`: `WHATSAPP_PROVIDER=meta`, `META_TOKEN`, `META_PHONE_NUMBER_ID`, `META_VERIFY_TOKEN`, `META_APP_SECRET` (valida que los webhooks vengan de Meta).

---

## 4. Google Maps (Perfil de Empresa)

1. En **Panel → Ajustes → Enlaces y QR** copia el **enlace para Google Maps** (`https://…/reservar?src=google`).
2. En tu Perfil de Empresa de Google: **Editar perfil → Reservas / Enlaces de citas** y pega el enlace. En la ficha aparecerá el botón **Reservar**.
3. Desde ahí el cliente reserva sin abrir WhatsApp: escribe su nombre y su número, y la confirmación le llega por WhatsApp. Con Meta, este caso necesita la plantilla del paso 3b.5.

En la misma pantalla está el **QR de WhatsApp** para imprimir y poner en el mostrador o el espejo.

## 5. Google Calendar (opcional)

1. En [Google Cloud Console](https://console.cloud.google.com) crea un proyecto, habilita **Google Calendar API** y crea una **cuenta de servicio**. Descarga su clave JSON como `google-service-account.json` en la raíz del proyecto.
2. En Google Calendar, **comparte** el calendario (el general o el de cada barbero) con el email de la cuenta de servicio, con permiso *Hacer cambios en eventos*.
3. En `.env`: `GOOGLE_SERVICE_ACCOUNT_FILE=/app/google-service-account.json` y `GOOGLE_CALENDAR_ID=` (el ID del calendario general). Para un calendario por barbero, pon su ID en *Panel → Ajustes → Equipo → Editar*.
4. Descomenta la línea del archivo JSON en `deploy/docker-compose.yml`.

Las citas crean eventos y las cancelaciones o reagendados los borran. Por ahora la sincronización es de un solo sentido: un evento creado a mano en Google Calendar **no** bloquea horarios; para eso usa *Bloquear* en el panel.

---

## Reglas del negocio (en `.env`)

| Variable | Por defecto | Qué hace |
|---|---|---|
| `SLOT_STEP_MIN` | 30 | Cada cuántos minutos se ofrecen horarios |
| `MIN_LEAD_MIN` | 30 | Anticipación mínima para reservar |
| `BOOKING_DAYS` | 14 | Días a futuro visibles |
| `REMINDER_HOURS` | 24 | Horas antes de la cita para el recordatorio |
| `NO_SHOW_LIMIT` | 2 | Faltas para pasar a lista negra |

Otros comportamientos:
- Un cliente solo puede tener **una cita próxima** a la vez (para otra, reagenda o cancela).
- Si reserva con menos de 6 h de anticipación, no se manda recordatorio: la confirmación ya sirve de aviso.
- **Reagendar** mantiene la cita original hasta que el cliente elige el nuevo horario.
- "Cualquier barbero" asigna al que tenga menos citas ese día.

## Estructura

```
src/
  server.js        rutas HTTP (reservas, panel, admin, webhooks, simulador)
  appointments.js  reservar, reagendar, cancelar, inasistencias, lista negra
  bot.js           conversación de WhatsApp y lectura de webhooks
  whatsapp.js      envío de mensajes (mock / evolution / meta)
  reminders.js     recordatorios automáticos cada 5 min
  slots.js         cálculo de horarios libres
  gcal.js          Google Calendar
  db.js            esquema SQLite y datos iniciales
public/            reservar.html · panel.html · simulador.html
deploy/            docker-compose + Caddy (HTTPS) para el VPS
```
