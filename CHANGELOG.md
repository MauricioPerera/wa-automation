# Changelog

All notable changes to this project will be documented in this file.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.3.2] — 2026-05-20

### Notes (investigación en profundidad sobre disponibilidad de media)
- **Mensajes enviados desde teléfono** (`fromMe: true`, enviados desde otro dispositivo): `mediaData.directPath` y `mediaData.mediaKey` son `null` en el desktop. El protocolo multi-device de WhatsApp no distribuye la clave de descifrado a los dispositivos secundarios para los propios mensajes salientes. Resultado: `mediakey_expired`, sin posibilidad de descarga.
- **Mensajes enviados desde Desktop** (`fromMe: true`, grabados y enviados desde la misma sesión WebView2): `mediaData.mediaBlob` es un objeto truthy pero con `size: 0`. El buffer se libera de memoria inmediatamente después del envío. Resultado: `ok: true, data: "data:image/jpeg;base64,"` (blob vacío).
- **La API filtra correctamente `fromMe: true`** — el webhook solo dispara para mensajes entrantes de otros contactos; este es el caso de uso correcto.
- **Mensajes entrantes** (`fromMe: false`) recibidos mientras la API está activa: `directPath` y `mediaKey` están disponibles; `downloadMedia()` los descarga y devuelve el blob completo. Este es el único escenario donde la descarga funciona de forma confiable.

---

## [1.3.1] — 2026-05-20

### Fixed
- **`lib/wa.js`** — `downloadMedia()` usaba `mediaData.blob` (siempre `undefined`); corregido a `mediaData.mediaBlob` (getter MobX real, descubierto inspeccionando el prototipo del objeto)
- **`lib/wa.js`** — `msg.downloadMedia()` se llamaba sin parámetros; ahora se llama con `{ downloadEvenIfExpensive: true, isUserInitiated: true }` para eludir los filtros internos de WhatsApp (conexión cara, mensajes no confiables)
- **`lib/wa.js`** — Conversión del blob usa `WAWebMediaUtils.convertToDataURI` cuando está disponible (más rápido que `FileReader`); `FileReader` como fallback
- **`lib/wa.js`** — Respuesta de error distingue `mediakey_expired` (mensaje viejo sin clave de descifrado en memoria) de `download_failed` (error de red u otro), reemplazando el genérico `not_cached`
- **`README.md`** — Documentada la limitación de `mediaKey`: los adjuntos solo son descargables para mensajes recibidos **mientras la API está corriendo**; los mensajes anteriores al arranque tienen la clave expirada y no pueden recuperarse

### Notes
- La `mediaKey` es la clave de descifrado AES del adjunto. WhatsApp la mantiene en memoria del cliente solo mientras el mensaje es reciente. Es parte del diseño E2E: sin la clave, el archivo cifrado en los servidores de Meta es irrecuperable desde el cliente, sin importar el módulo interno que se use.

---

## [1.3.0] — 2026-05-20

### Added
- **`downloadMedia(cdp, chatId, msgId)`** en `lib/wa.js` — descarga el adjunto de un mensaje y lo devuelve como data URL base64; intenta `msg.downloadMedia()` si el blob no está en memoria
- **`GET /media?chatId=&msgId=`** — endpoint para descarga de adjuntos bajo demanda; devuelve `{ ok, data, mimetype, size, type, filename }`
- **`WA_MEDIA_IN_WEBHOOK=true`** — cuando está activo, incluye `media.base64` en el payload del webhook para imagen, audio, ptt, video, documento y sticker; respeta `WA_MEDIA_MAX_SIZE`
- **`WA_MEDIA_MAX_SIZE`** — límite de tamaño de adjunto (default 10 MB); archivos mayores se omiten del webhook y devuelven 413 en `/media`
- **Campos de media en todos los mensajes**: `mimetype`, `filename`, `caption`, `duration`, `size` ahora incluidos en el payload del webhook y en `getChats()`
- **Soporte de todos los tipos de mensaje** en el webhook: `image`, `audio`, `ptt`, `video`, `document`, `sticker`, además de `chat`; se filtran solo los tipos de sistema (`notification`, `e2e_notification`, `revoked`, etc.)

### Changed
- `lib/wa.js` — `getChats()` expone `mimetype`, `filename`, `caption`, `duration`, `size` en `last`
- `wa-api.js` — `dispatchMessage()` ya no filtra por `type === 'chat'`; log incluye tipo y caption/filename cuando aplica
- `.env.example` — documentadas `WA_MEDIA_IN_WEBHOOK` y `WA_MEDIA_MAX_SIZE`

---

## [1.2.0] — 2026-05-20

### Added
- **`lib/js-doc-store.js`** — base de datos de documentos embebida (vendored desde [js-doc-store](https://github.com/MauricioPerera/js-doc-store)), zero dependencias npm, índices hash/sorted, queries estilo MongoDB
- **`lib/db.js`** — inicialización del DocStore, colección `contacts` con índice único sobre `chatId`, funciones `upsertContact()` y `syncChats()`
- **`data/`** — directorio de persistencia generado en runtime (ignorado por git)
- **Sincronización automática de contactos**: al arrancar, `wa-api.js` sincroniza todos los chats de WhatsApp a la DB local; durante el polling, cada mensaje nuevo hace upsert del contacto
- **Nuevos endpoints en `wa-api.js`**:
  - `GET /contacts` — contactos persistidos con filtros `?name=`, `?isGroup=`, `?tag=`
  - `GET /contacts/:chatId` — un contacto por chatId (URL-encoded)
  - `PATCH /contacts/:chatId` — actualiza `tags`, `metadata`, `notes`, `chatName`
  - `POST /contacts/sync` — re-sincronización manual completa con WhatsApp
- **Esquema de contacto**: `chatId`, `chatName`, `isGroup`, `firstSeenAt`, `updatedAt`, `lastSeen`, `lastMessageBody`, `tags[]`, `metadata{}`, `notes`

### Changed
- `README.md` — tabla de archivos actualizada; sección "4. API HTTP" expandida con todos los endpoints de `/contacts`, esquema del documento, ejemplos de filtros y descripción de campos editables vs. sincronizados
- `.gitignore` — excluye `data/`

---

## [1.1.0] — 2026-05-20

### Added
- **`wa-api.js`** — servidor HTTP local (zero dependencias npm) que expone WhatsApp como API REST:
  - `GET /status` — estado del servidor y configuración activa
  - `GET /chats` — lista completa de chats con último mensaje
  - `GET /chats/:id` — chat individual por chatId
  - `POST /messages` — enviar mensaje por chatId exacto, nombre de contacto, o número de teléfono
- **Webhook saliente** — cuando llega un mensaje, hace POST a `WA_WEBHOOK_URL` con `{ event, chat, message }`; si la respuesta incluye `{ reply }`, lo envía automáticamente con typing indicator
- **Autenticación** via `WA_API_KEY` — soporta `x-api-key` y `Authorization: Bearer`; el webhook saliente incluye `x-webhook-key` para verificación del receptor
- **`npm run api`** — script para iniciar el servidor API
- Variables de entorno: `WA_API_PORT`, `WA_API_KEY`, `WA_WEBHOOK_URL`, `WA_WEBHOOK_TIMEOUT_MS`

### Changed
- `.env.example` — documentadas las nuevas variables de la API
- `package.json` — versión 1.1.0, script `api` agregado
- `README.md` — nueva sección "4. API HTTP" con endpoints, webhook, autenticación y ejemplo n8n

---

## [1.0.0] — 2026-05-20

### Added
- **`wa-listener.ps1`** — captura de notificaciones entrantes via Windows WinRT `UserNotificationListener`, sin CDP ni reinicio de WhatsApp
- **`start-cdp.ps1`** — relanza WhatsApp Desktop inyectando `--remote-debugging-port` en el WebView2 embebido
- **`setup.ps1`** — detección automática de WhatsApp via `Get-AppxPackage`, genera `wa.config.json` y copia `.env.example`
- **`wa-send.js`** — envío de mensajes individuales por nombre de contacto, nombre de grupo, o número de teléfono; listado de chats con `--list`
- **`wa-bot.js`** — bot de respuesta automática con tres modos:
  - `echo` — repite el mensaje recibido (testing)
  - `rules` — responde por palabras clave desde `wa-bot-rules.json`
  - `ai` — respuestas generadas con Claude (Anthropic API)
- **`lib/cdp.js`** — cliente CDP sobre WebSocket nativo de Node.js (sin dependencias npm)
- **`lib/wa.js`** — wrappers sobre módulos internos `WAWeb*` de WhatsApp Web con auto-discovery: si los nombres de módulo cambian en una actualización de WhatsApp, los redescubre analizando los scripts cargados
- **Routing por contacto** en `wa-bot-rules.json`: asigna modo diferente a cada chat según nombre y tipo (individual/grupo), con fallback a defaults por tipo y último fallback a `WA_MODE`
- **Typing indicator** — simula "escribiendo..." via `WAWebChatStateBridge` con duración proporcional a la longitud de la respuesta y variación aleatoria para comportamiento humano
- **Historial de conversación por chat** en modo AI (configurable via `WA_AI_HISTORY_LEN`, por defecto 10 mensajes)
- **Zero dependencias npm** — usa Node.js 21+ nativo: `WebSocket`, `fetch`, `fs`, `path`
- **`.env` nativo** — carga de variables de entorno sin `dotenv`
- **`README.md`** — documentación completa con arquitectura, módulos descubiertos, estructura de objetos internos de WhatsApp Web, limitaciones conocidas y flujo de uso

### Technical notes
- WhatsApp Desktop (Microsoft Store) corre como WinUI 3 con WebView2 embebido cargando `web.whatsapp.com`
- `window.Store` no disponible en WhatsApp Web v2.2616+; se usa `window.require("WAWeb*")` directamente
- Módulos clave: `WAWebChatCollection`, `WAWebSendTextMsgChatAction`, `WAWebChatStateBridge`
- CDP habilitado via `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`
- Soporta IDs `@c.us` (individuales), `@g.us` (grupos) y `@lid` (Linked Device ID)
