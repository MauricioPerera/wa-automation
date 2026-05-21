# WhatsApp Desktop Automation

Herramientas para monitorear, enviar mensajes y ejecutar un bot automático sobre **WhatsApp Desktop (Microsoft Store)** en Windows 10/11, sin modificar la app ni usar dependencias externas.

---

## Arquitectura general

```
WhatsApp Desktop
  └─ WhatsApp.Root.exe (WinUI 3)
       └─ msedgewebview2.exe  ← motor Chromium embebido (WebView2)
            └─ web.whatsapp.com  ← app web cargada dentro del WebView
                 ├─ WAWebChatCollection    → lista de chats
                 └─ WAWebSendTextMsgChatAction → envío de mensajes

Herramientas externas:
  wa-listener.ps1  → captura notificaciones via Windows WinRT API
  wa-cdp-start.ps1 → habilita puerto CDP 9222 en el WebView2
  wa-send.js       → envía mensajes via CDP + JS injection
  wa-bot.js        → bot completo que recibe y responde automáticamente
```

---

## Archivos

| Archivo | Descripción |
|---|---|
| `wa-api.js` | Servidor HTTP REST + webhooks (punto de entrada principal) |
| `wa-bot.js` | Bot autónomo de respuesta automática (alternativa a la API) |
| `wa-send.js` | Envía mensajes individuales por nombre o número (CLI) |
| `wa-listener.ps1` | Captura notificaciones entrantes via WinRT (no requiere CDP) |
| `wa-cdp-start.ps1` | Relanza WhatsApp con el puerto CDP 9222 habilitado |
| `wa-bot-rules.json` | Reglas de respuesta y routing del bot |
| `lib/cdp.js` | Cliente CDP sobre WebSocket nativo |
| `lib/wa.js` | Wrappers sobre módulos internos `WAWeb*` con auto-discovery |
| `lib/db.js` | Inicialización del DocStore y operaciones de contactos |
| `lib/js-doc-store.js` | Base de datos de documentos embebida (vendored, zero deps) |
| `data/` | Base de datos local de contactos (generada en runtime, no versionada) |

---

## Requisitos

- Windows 10 v1803+ / Windows 11
- WhatsApp Desktop instalado desde la Microsoft Store
  - El Package ID se detecta automáticamente con `setup.ps1`
- Node.js 21+ (para WebSocket nativo sin dependencias)
- PowerShell 5.1+

---

## Rutas de datos de WhatsApp

Las rutas exactas varían por usuario y versión. `setup.ps1` las detecta y guarda en `wa.config.json`.

```
Binarios (solo lectura, protegidos por Windows):
  C:\Program Files\WindowsApps\
    <PackageName_Version_x64__PublisherId>\

Datos de usuario:
  C:\Users\<usuario>\AppData\Local\Packages\
    <PackageFamilyName>\
      LocalState\           → session.db, contacts.db, logs
      LocalCache\EBWebView\ → caché Chromium: IndexedDB, Cache HTTP
```

---

## 1. Notification Listener (`wa-listener.ps1`)

Captura mensajes entrantes a través de la API `UserNotificationListener` de Windows.
**No requiere CDP ni reiniciar WhatsApp.**

### Uso

```powershell
powershell -ExecutionPolicy Bypass -File wa-listener.ps1
powershell -ExecutionPolicy Bypass -File wa-listener.ps1 -LogPath "C:\logs\wa.txt" -PollingMs 250
```

### Parámetros

| Parámetro | Default | Descripción |
|---|---|---|
| `-LogPath` | `whatsapp_log.txt` | Archivo donde se guardan los eventos |
| `-PollingMs` | `500` | Intervalo de sondeo en milisegundos |

### Salida

```
[2026-05-20 14:32:07]  Juan Pérez  >>  Hola, cómo estás?
[2026-05-20 14:32:45]  Grupo Familia  >>  María: 😂 miren esto
```

### Limitaciones

- No captura mensajes cuando WhatsApp está en primer plano (Windows suprime la notificación).
- No captura archivos multimedia, solo el texto de la notificación.
- Requiere que el permiso de notificaciones esté habilitado en Windows:
  `Configuración > Privacidad y seguridad > Notificaciones`

---

## 2. Habilitar CDP (`wa-cdp-start.ps1`)

Cierra WhatsApp y lo relanza inyectando `--remote-debugging-port=9222` en el WebView2.
**Requerido antes de usar `wa-send.js` y `wa-bot.js`.**

### Uso

```powershell
powershell -ExecutionPolicy Bypass -File wa-cdp-start.ps1
powershell -ExecutionPolicy Bypass -File wa-cdp-start.ps1 -Port 9222
```

### Cómo funciona

1. Cierra los procesos `WhatsApp.Root.exe` y `msedgewebview2.exe`.
2. Establece la variable de entorno `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`.
3. Lanza `WhatsApp.Root.exe` desde el mismo proceso, por lo que el WebView2 hijo hereda el flag.
4. Espera hasta 30 segundos a que el puerto CDP responda.

### Si el env var no funciona (sandbox MSIX)

Alternativa por registro de Windows (ejecutar una sola vez):

```powershell
$key = "HKCU:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
New-Item $key -Force | Out-Null
# Reemplaza <PackageFamilyName> con el valor de wa.config.json (campo packageFamilyName)
Set-ItemProperty $key -Name "<PackageFamilyName>" -Value "--remote-debugging-port=9222"
```

Para deshabilitarlo:

```powershell
Remove-Item "HKCU:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments" -Force
```

---

## 3. Enviar mensajes (`wa-send.js`)

Envía mensajes de texto a cualquier chat usando los módulos internos de WhatsApp Web vía CDP.

### Uso

```powershell
# Listar todos los chats disponibles
node wa-send.js --list

# Enviar por nombre de contacto
node wa-send.js "Juan" "Hola!"

# Enviar por nombre de grupo
node wa-send.js "Trabajo" "Reunión a las 15hs"

# Enviar por número de teléfono
node wa-send.js 549XXXXXXXXXX "Hola!"

# Puerto CDP personalizado
node wa-send.js --port=9223 "Juan" "Hola!"
```

### Módulos internos usados

Descubiertos analizando los 55 scripts de WhatsApp Web cargados en el WebView2:

| Módulo | Función |
|---|---|
| `WAWebChatCollection` | Lista y búsqueda de chats (`ChatCollection.getModelsArray()`) |
| `WAWebSendTextMsgChatAction` | Envío de mensajes de texto (`sendTextMsgToChat(chat, text)`) |

### Cómo funciona

1. Obtiene la lista de targets CDP en `http://localhost:9222/json`.
2. Conecta WebSocket al target `page` de `web.whatsapp.com`.
3. Inyecta JavaScript via `Runtime.evaluate` (CDP) que llama a los módulos internos de WhatsApp Web.
4. Retorna el resultado como JSON.

---

## 4. API HTTP (`wa-api.js`)

Servidor HTTP local que expone WhatsApp como una API REST y dispara webhooks cuando llegan mensajes. Permite construir cualquier automatización desde herramientas externas (n8n, Make, Zapier, scripts propios) sin tocar el código Node.js.

### Uso

```powershell
node wa-api.js
# o
npm run api
```

### Variables de entorno

| Variable | Default | Descripción |
|---|---|---|
| `WA_API_PORT` | `3000` | Puerto del servidor HTTP |
| `WA_API_KEY` | — | Si se define, requiere `x-api-key` o `Authorization: Bearer` en cada request |
| `WA_WEBHOOK_URL` | — | URL que recibe los mensajes entrantes |
| `WA_WEBHOOK_TIMEOUT_MS` | `5000` | Timeout de respuesta del webhook (ms) |
| `WA_CDP_PORT` | `9222` | Puerto CDP |
| `WA_POLL_MS` | `1000` | Intervalo de sondeo |
| `WA_IGNORE_GROUPS` | `false` | `true` para ignorar mensajes de grupos |

### Endpoints

#### `GET /status`
```json
{ "status": "ok", "cdpPort": 9222, "webhook": "http://...", "authRequired": true }
```

#### `GET /chats`
Lista de chats en vivo desde WhatsApp (refleja el estado actual de la app).
```json
[
  {
    "chatId": "5491234567890@c.us",
    "chatName": "Juan Pérez",
    "isGroup": false,
    "last": { "id": "...", "body": "hola", "type": "chat", "fromMe": false, "t": 1234567890 }
  }
]
```

#### `GET /chats/:chatId`
Un chat en vivo por ID exacto (URL-encoded).

#### `POST /messages`
Envía un mensaje. El campo `to` acepta chatId exacto, nombre de contacto, o número de teléfono.
```json
// Request
{ "to": "Juan Pérez", "text": "Hola!" }
{ "to": "5491234567890@c.us", "text": "Hola!" }
{ "to": "549XXXXXXXXXX", "text": "Hola!" }

// Response
{ "ok": true, "chatId": "5491234567890@c.us", "chatName": "Juan Pérez" }
```

#### `GET /contacts`
Contactos persistidos en la base de datos local. Se sincronizan al arrancar y se actualizan con cada mensaje entrante. Soporta filtros por query string.

```
GET /contacts                     → todos los contactos (ordenados por nombre)
GET /contacts?name=juan           → búsqueda parcial por nombre (case-insensitive)
GET /contacts?isGroup=true        → solo grupos
GET /contacts?isGroup=false       → solo individuales
GET /contacts?tag=vip             → filtrar por tag
```

Esquema de un contacto:
```json
{
  "_id": "mperu1lt-wduuya-3",
  "chatId": "5491234567890@c.us",
  "chatName": "Juan Pérez",
  "isGroup": false,
  "firstSeenAt": 1748000000000,
  "updatedAt": 1748000000000,
  "lastSeen": 1748000000,
  "lastMessageBody": "hola",
  "tags": ["vip", "cliente"],
  "metadata": { "priority": "high" },
  "notes": "Contacto preferencial"
}
```

#### `GET /contacts/:chatId`
Un contacto por `chatId` (URL-encoded: `@` → `%40`).
```
GET /contacts/5491234567890%40c.us
```

#### `PATCH /contacts/:chatId`
Actualiza campos personalizables de un contacto. Los campos `chatId`, `chatName`, `isGroup`, `firstSeenAt`, `lastSeen` y `lastMessageBody` se mantienen sincronizados con WhatsApp y no deben modificarse manualmente.

```json
// Request — todos los campos son opcionales
{
  "tags":     ["vip", "cliente"],
  "metadata": { "crm_id": "C-001", "priority": "high" },
  "notes":    "Llamar los martes",
  "chatName": "Juan (alias)"
}

// Response — contacto actualizado completo
{ "_id": "...", "chatId": "...", "tags": ["vip", "cliente"], ... }
```

#### `POST /contacts/sync`
Fuerza una re-sincronización completa de todos los chats de WhatsApp con la base de datos local. Útil después de agregar nuevos contactos o grupos.
```json
{ "ok": true, "inserted": 5, "updated": 557, "total": 562 }
```

#### `GET /media?chatId=&msgId=`
Descarga el adjunto de un mensaje y lo devuelve como data URL base64. Útil para pasar imágenes a una API de visión o audio a transcripción sin configurar `WA_MEDIA_IN_WEBHOOK`.

```
GET /media?chatId=5491234567890%40c.us&msgId=true_5491234567890%40c.us_ABCD1234
```

```json
{
  "ok": true,
  "data": "data:image/jpeg;base64,/9j/4AAQSkZJRgAB...",
  "mimetype": "image/jpeg",
  "size": 45231,
  "type": "image",
  "filename": null
}
```

**Respuestas de error:**

| Caso | HTTP | Body |
|---|---|---|
| Adjunto disponible | 200 | `{ "ok": true, "data": "data:...", ... }` |
| `mediaKey` expirada (mensaje viejo) | 422 | `{ "error": "media_not_available", "reason": "mediakey_expired" }` |
| Descarga fallida (error de red) | 422 | `{ "error": "media_not_available", "reason": "download_failed" }` |
| Archivo supera `WA_MEDIA_MAX_SIZE` | 413 | `{ "error": "File too large: N bytes" }` |

> **Limitación importante — `mediaKey` y mensajes viejos**
>
> WhatsApp cifra los adjuntos en sus servidores. La clave de descifrado (`mediaKey`) solo existe en memoria mientras el mensaje es reciente. Para mensajes anteriores al arranque de la API, la `mediaKey` ya no está disponible y el archivo no puede descargarse.
>
> **El flujo funciona únicamente para mensajes recibidos mientras la API está corriendo.** Para esos mensajes, la `mediaKey` está en memoria, `downloadMedia()` descarga y descifra el archivo, y el blob queda disponible.

### Adjuntos en el webhook

Cuando `WA_MEDIA_IN_WEBHOOK=true`, el payload incluye `media.base64` para imagen, audio, voz, video, documento y sticker. Solo aplica a mensajes recibidos en tiempo real (misma restricción de `mediaKey`).

Tipos de mensaje soportados:

| `type` | Descripción |
|---|---|
| `chat` | Texto |
| `image` | Foto |
| `audio` | Audio |
| `ptt` | Nota de voz (push-to-talk) |
| `video` | Video |
| `document` | Documento (PDF, DOCX, etc.) |
| `sticker` | Sticker |

Payload con adjunto:
```json
{
  "event": "message",
  "chat": { "chatId": "...", "chatName": "Juan", "isGroup": false },
  "message": {
    "id": "...",
    "type": "image",
    "body": "",
    "caption": "mirá esto",
    "t": 1748000000,
    "notifyName": null,
    "mimetype": "image/jpeg",
    "filename": null,
    "duration": null,
    "size": 45231,
    "media": {
      "base64": "data:image/jpeg;base64,/9j/4AAQ...",
      "mimetype": "image/jpeg",
      "size": 45231
    }
  }
}
```

### Variables de entorno para media

| Variable | Default | Descripción |
|---|---|---|
| `WA_MEDIA_IN_WEBHOOK` | `false` | `true` para incluir base64 del adjunto en el webhook |
| `WA_MEDIA_MAX_SIZE` | `10485760` | Tamaño máximo en bytes (10 MB); adjuntos mayores se omiten |

### Cómo probar la descarga de media

1. Iniciar la API: `npm run api`
2. Configurar `WA_MEDIA_IN_WEBHOOK=true` en `.env`
3. Enviar (o recibir) una imagen o nota de voz **mientras la API está corriendo**
4. El webhook recibirá el payload con `message.media.base64` listo para usar

Para pruebas puntuales sin webhook, usar `GET /media` con el `msgId` del mensaje reciente que aparece en el log de la API.

### Ejemplo: transcribir nota de voz con Whisper

En n8n, al recibir un mensaje `type: "ptt"` en tiempo real:
1. Nodo **Webhook** recibe el evento con `media.base64`
2. Nodo **HTTP Request** → POST a Whisper API con el audio en base64
3. Nodo **Respond to Webhook** → `{ "reply": "<transcripción>" }`

### Ejemplo: leer imagen con Claude

```javascript
// En tu webhook receiver:
if (message.type === 'image' && message.media?.base64) {
  const response = await anthropic.messages.create({
    model: 'claude-opus-4-7',
    max_tokens: 1024,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: message.media.mimetype, data: message.media.base64.split(',')[1] } },
        { type: 'text', text: message.caption || '¿Qué hay en esta imagen?' }
      ]
    }]
  });
  return { reply: response.content[0].text };
}
```

### Autenticación

Si `WA_API_KEY` está definida, cada request debe incluir uno de:
```
x-api-key: tu-clave
Authorization: Bearer tu-clave
```

Los webhooks salientes incluyen `x-webhook-key: tu-clave` para que el receptor pueda verificar el origen.

### Webhook saliente

Cuando llega un mensaje, la API hace `POST WA_WEBHOOK_URL` con:
```json
{
  "event": "message",
  "chat": {
    "chatId": "5491234567890@c.us",
    "chatName": "Juan Pérez",
    "isGroup": false
  },
  "message": {
    "id": "...",
    "body": "hola",
    "type": "chat",
    "t": 1234567890,
    "notifyName": null
  }
}
```

Si la respuesta del webhook incluye `{ "reply": "texto" }`, la API lo envía automáticamente con typing indicator.

### Integración con n8n

1. Crear un nodo **Webhook** en n8n con método POST
2. Copiar la URL generada en `WA_WEBHOOK_URL`
3. Usar el nodo **Respond to Webhook** para enviar `{ "reply": "..." }`
4. O encadenar cualquier lógica y llamar `POST /messages` al final

---

## 5. Bot automático (`wa-bot.js`)

Bot que sondea continuamente los chats, detecta mensajes entrantes y responde automáticamente.

### Uso

```powershell
# Modo echo (devuelve el mismo mensaje)
node wa-bot.js

# Modo reglas (palabras clave desde wa-bot-rules.json)
$env:WA_MODE="rules"; node wa-bot.js

# Modo AI con Claude (Anthropic)
$env:WA_MODE="ai"
$env:ANTHROPIC_API_KEY="sk-ant-..."
node wa-bot.js

# Ignorar grupos, respuesta más rápida
$env:WA_IGNORE_GROUPS="true"
$env:WA_REPLY_DELAY_MS="400"
node wa-bot.js
```

### Variables de entorno

| Variable | Default | Descripción |
|---|---|---|
| `WA_MODE` | `echo` | Modo de respuesta: `echo`, `rules`, `ai` |
| `WA_CDP_PORT` | `9222` | Puerto CDP |
| `WA_POLL_MS` | `1000` | Intervalo de sondeo en milisegundos |
| `WA_REPLY_DELAY_MS` | `800` | Pausa antes de responder (simula escritura humana) |
| `WA_IGNORE_GROUPS` | `false` | `true` para ignorar mensajes de grupos |
| `WA_SYSTEM_PROMPT` | *(ver código)* | Prompt del sistema para modo AI |
| `ANTHROPIC_API_KEY` | — | Activa modo AI automáticamente si está presente |

### Modos de respuesta

**echo** — Repite el mensaje recibido (útil para testing):
```
[17:38:01] RECV  Juan: hola bot
[17:38:02] SEND  → Juan: [echo] hola bot
```

**rules** — Responde según palabras clave definidas en `wa-bot-rules.json`:
```json
{
  "rules": [
    { "match": "hola",  "reply": "Hola! Soy un bot." },
    { "match": "hora",  "reply": "{{TIME}}" },
    { "match": "ping",  "reply": "pong 🏓" }
  ],
  "defaultReply": null,
  "ignoreGroups": false,
  "ignoreContacts": ["spam_contact"]
}
```

Plantillas disponibles en `reply`: `{{TIME}}` (hora actual), `{{DATE}}` (fecha completa).

**ai** — Genera respuestas con Claude vía Anthropic API:
- Modelo: `claude-haiku-4-5-20251001` (rápido, bajo costo)
- Mantiene historial de conversación por chat (últimos 10 mensajes)
- Responde en el idioma del usuario
- Configurable vía `WA_SYSTEM_PROMPT`

### Cómo funciona

1. Conecta a CDP y espera a que `WAWebChatCollection` esté disponible.
2. Toma un snapshot inicial de todos los IDs de mensajes actuales (para no responder mensajes viejos).
3. Cada `WA_POLL_MS` ms, ejecuta JS que llama a `chat.msgs.last()` en cada chat.
4. Si el último mensaje cambió y `fromMe === false`: lo procesa y responde.
5. Rastrea el último ID procesado por chat para evitar respuestas duplicadas.

---

## Flujo completo recomendado

```powershell
# 1. Habilitar CDP (una vez por sesión de WhatsApp)
powershell -ExecutionPolicy Bypass -File wa-cdp-start.ps1

# 2. Verificar chats disponibles
node wa-send.js --list

# 3. Enviar un mensaje puntual
node wa-send.js "Contacto" "Mensaje"

# 4. Iniciar el bot
$env:WA_MODE="ai"
$env:ANTHROPIC_API_KEY="sk-ant-..."
node wa-bot.js
```

---

## Descubrimiento técnico

### Búsqueda de módulos internos

WhatsApp Web usa un bundler webpack con IDs de módulo como strings (`WAWeb*`).
Para encontrar los módulos correctos en la versión `2.2616.100.0`:

1. Se descargaron los 55 scripts JS cargados desde `static.whatsapp.net`.
2. Se extrajeron 10.097 IDs únicos con el patrón `WAWeb[A-Za-z0-9]+`.
3. Se probó cada ID con `window.require(id)` vía CDP.
4. Se identificaron los módulos funcionales relevantes para envío y lectura.

### Módulos relevantes encontrados

| Módulo | Exports clave |
|---|---|
| `WAWebChatCollection` | `ChatCollection`, `ChatCollectionImpl` |
| `WAWebSendTextMsgChatAction` | `sendTextMsgToChat`, `createTextMsgData`, `addAndSendTextMsg` |
| `WAWebSendMsgChatAction` | `addAndSendMsgToChat`, `resendMsgToChat` |
| `WAWebChatSendMessages` | `sendDeleteMsgs`, `sendStarMsgs`, `sendGroupInviteMessage` |
| `WAWebChatStateBridge` | `sendChatStateComposing`, `sendChatStatePaused` |
| `WAWebApiContact` | `createOrMergeAddressBookContacts` |
| `WAWebSignal` | `Cipher`, `Session` |

### Estructura de objetos internos

**Chat object** (`ChatCollection.getModelsArray()[n]`):
```javascript
chat.id._serialized   // "120363422018753020@g.us" (grupos) o "549...@c.us" (individuales) o "...@lid" (LID)
chat.name             // nombre del chat
chat.formattedTitle   // título formateado
chat.isGroup          // boolean
chat.unreadCount      // mensajes no leídos
chat.msgs.last()      // último mensaje
chat.msgs._models     // array de mensajes cargados
```

**Message object** (`chat.msgs.last()`):
```javascript
msg.id._serialized    // ID único del mensaje
msg.id.fromMe         // true si lo enviamos nosotros
msg.body              // texto del mensaje
msg.type              // "chat" | "image" | "audio" | "document" | ...
msg.t                 // timestamp Unix
msg.notifyName        // nombre del remitente (en grupos)
msg.from._serialized  // JID del remitente
msg.author            // autor en grupos
```

**Nota sobre IDs `@lid`:** WhatsApp introdujo el sistema LID (Linked Device ID) para mayor privacidad. Algunos contactos tienen ID `@lid` en lugar del número de teléfono `@c.us`.

---

## Limitaciones conocidas

- El bot solo responde a mensajes de **texto** (`type === "chat"`). Imágenes, audio y documentos se ignoran.
- Si WhatsApp se reinicia sin usar `wa-cdp-start.ps1`, el puerto CDP se cierra y hay que volver a habilitarlo.
- Los módulos internos (`WAWeb*`) pueden cambiar de nombre en futuras actualizaciones de WhatsApp.
- El `wa-listener.ps1` no funciona cuando WhatsApp está en foco (notificaciones silenciosas).
- Mensajes en chats con `@lid` se detectan correctamente, pero para abrir nuevas conversaciones con `@lid` puede requerirse manejo especial.
