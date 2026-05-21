# Changelog

All notable changes to this project will be documented in this file.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
