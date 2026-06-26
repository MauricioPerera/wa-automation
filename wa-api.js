#!/usr/bin/env node
/**
 * wa-api.js — API HTTP local para WhatsApp Desktop via CDP.
 *
 * Endpoints:
 *   GET  /status              → estado del servidor
 *   GET  /chats               → lista de chats en vivo (WhatsApp)
 *   GET  /chats/:id           → un chat en vivo por chatId
 *   POST /messages            → enviar mensaje { to, text }
 *   GET  /contacts            → contactos persistidos en DB (?name=&isGroup=&tag=)
 *   GET  /contacts/:chatId    → un contacto por chatId
 *   PATCH /contacts/:chatId   → actualizar tags / metadata / notes
 *   POST /contacts/sync       → forzar re-sync completo con WhatsApp
 *
 * Webhook saliente (WA_WEBHOOK_URL):
 *   POST → { event, chat, message }
 *   Si la respuesta incluye { reply: "texto" }, se envía automáticamente.
 *
 * Variables de entorno (también desde .env):
 *   WA_API_PORT, WA_API_KEY, WA_WEBHOOK_URL, WA_WEBHOOK_TIMEOUT_MS,
 *   WA_CDP_PORT, WA_POLL_MS, WA_IGNORE_GROUPS
 */
'use strict';

loadEnv();

const http   = require('http');
const crypto = require('crypto');
const { connectToWhatsApp }                                        = require('./lib/cdp');
const { waitForModules, getChats, getNewMessages, sendText, findChat, sendTyping, downloadMedia } = require('./lib/wa');
const { contacts, upsertContact, syncChats, loadLastMsgIds, setLastMsgId } = require('./lib/db');

// ── Configuración ──────────────────────────────────────────────────────────────
const CFG = {
    port:             +(process.env.WA_API_PORT           ?? 3000),
    cdpPort:          +(process.env.WA_CDP_PORT           ?? 9222),
    pollMs:           +(process.env.WA_POLL_MS            ?? 1000),
    apiKey:            process.env.WA_API_KEY             ?? '',
    webhookUrl:        process.env.WA_WEBHOOK_URL         ?? '',
    webhookTimeoutMs: +(process.env.WA_WEBHOOK_TIMEOUT_MS ?? 5000),
    ignoreGroups:      process.env.WA_IGNORE_GROUPS === 'true',
    mediaInWebhook:    process.env.WA_MEDIA_IN_WEBHOOK === 'true',
    mediaMaxBytes:    +(process.env.WA_MEDIA_MAX_SIZE   ?? 10_485_760), // 10 MB default
};

// ── Logger ─────────────────────────────────────────────────────────────────────
const C = { reset:'\x1b[0m', green:'\x1b[32m', cyan:'\x1b[36m', yellow:'\x1b[33m', red:'\x1b[31m', gray:'\x1b[90m', bold:'\x1b[1m' };
function log(level, msg) {
    const ts    = new Date().toLocaleTimeString();
    const color = { INFO:C.cyan, IN:C.green, OUT:C.yellow, WARN:C.yellow, ERR:C.red }[level] ?? C.reset;
    console.log(`${C.gray}[${ts}]${C.reset} ${color}${C.bold}${level.padEnd(4)}${C.reset} ${msg}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── HTTP helpers ───────────────────────────────────────────────────────────────
function jsonRes(res, status, body) {
    const data = JSON.stringify(body, null, 2);
    res.writeHead(status, {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let buf = '';
        req.on('data', chunk => {
            buf += chunk;
            if (buf.length > 1_000_000) reject(new Error('Body too large'));
        });
        req.on('end',   () => resolve(buf));
        req.on('error', reject);
    });
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Comparación timing-safe de strings. Se hashea a SHA-256 (longitud fija)
// antes de comparar para no filtrar la longitud del secreto vía timing.
function safeEqual(a, b) {
    const sa = String(a), sb = String(b);
    if (sa.length === 0 || sb.length === 0) return false;
    const ha = crypto.createHash('sha256').update(sa).digest();
    const hb = crypto.createHash('sha256').update(sb).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function isAuthorized(req) {
    const remote = req.socket.remoteAddress;
    if (!CFG.apiKey) return LOOPBACK.has(remote);
    const auth   = req.headers['authorization'] ?? '';
    const key    = req.headers['x-api-key']     ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    return safeEqual(bearer, CFG.apiKey) || safeEqual(key, CFG.apiKey);
}

// ── Router ─────────────────────────────────────────────────────────────────────
async function router(req, res, cdp) {
    if (!isAuthorized(req)) return jsonRes(res, 401, { error: 'Unauthorized' });

    const url      = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method   = req.method;

    // GET /status
    if (method === 'GET' && pathname === '/status') {
        return jsonRes(res, 200, {
            status:   'ok',
            cdpPort:  CFG.cdpPort,
            webhook:  CFG.webhookUrl || null,
            authRequired: !!CFG.apiKey,
        });
    }

    // GET /chats
    if (method === 'GET' && pathname === '/chats') {
        const chats = await getChats(cdp);
        return jsonRes(res, 200, chats);
    }

    // GET /chats/:id
    if (method === 'GET' && pathname.startsWith('/chats/')) {
        const chatId = decodeURIComponent(pathname.slice(7));
        const chats  = await getChats(cdp);
        const chat   = chats.find(c => c.chatId === chatId);
        if (!chat) return jsonRes(res, 404, { error: `Chat not found: ${chatId}` });
        return jsonRes(res, 200, chat);
    }

    // POST /messages
    if (method === 'POST' && pathname === '/messages') {
        let body;
        try   { body = JSON.parse(await readBody(req)); }
        catch { return jsonRes(res, 400, { error: 'Invalid JSON body' }); }

        const { to, text } = body ?? {};
        if (!to)   return jsonRes(res, 400, { error: 'Required: to (chatId, name, or phone)' });
        if (!text) return jsonRes(res, 400, { error: 'Required: text' });

        // Buscar chat: chatId exacto (contiene @) o por nombre/teléfono
        let chat;
        if (String(to).includes('@')) {
            const chats = await getChats(cdp);
            chat = chats.find(c => c.chatId === to) ?? null;
        } else {
            chat = await findChat(cdp, String(to));
        }
        if (!chat) return jsonRes(res, 404, { error: `Chat not found: ${to}` });

        await sendText(cdp, chat.chatId, text);
        log('OUT', `→ ${chat.chatName}: ${String(text).substring(0, 80)}`);
        return jsonRes(res, 200, { ok: true, chatId: chat.chatId, chatName: chat.chatName });
    }

    // GET /contacts  — consulta la DB local (?name=&isGroup=true|false&tag=)
    if (method === 'GET' && pathname === '/contacts') {
        const name    = url.searchParams.get('name');
        const isGroup = url.searchParams.get('isGroup');
        const tag     = url.searchParams.get('tag');

        let filter = {};
        if (isGroup !== null) filter.isGroup = isGroup === 'true';
        if (tag)              filter.tags    = { $contains: tag };

        let results = contacts.find(filter).sort({ chatName: 1 }).toArray();

        if (name) {
            const q = name.toLowerCase();
            results = results.filter(c => c.chatName?.toLowerCase().includes(q));
        }

        return jsonRes(res, 200, results);
    }

    // POST /contacts/sync  — re-sync manual con WhatsApp
    if (method === 'POST' && pathname === '/contacts/sync') {
        const chats = await getChats(cdp);
        const stats = syncChats(chats);
        log('INFO', `Sync manual: +${stats.inserted} nuevos, ${stats.updated} actualizados`);
        return jsonRes(res, 200, { ok: true, ...stats, total: contacts.count() });
    }

    // GET /contacts/:chatId
    if (method === 'GET' && pathname.startsWith('/contacts/')) {
        const chatId = decodeURIComponent(pathname.slice(10));
        const contact = contacts.findOne({ chatId });
        if (!contact) return jsonRes(res, 404, { error: `Contact not found: ${chatId}` });
        return jsonRes(res, 200, contact);
    }

    // PATCH /contacts/:chatId  — actualiza tags, metadata, notes
    if (method === 'PATCH' && pathname.startsWith('/contacts/')) {
        const chatId = decodeURIComponent(pathname.slice(10));
        const existing = contacts.findOne({ chatId });
        if (!existing) return jsonRes(res, 404, { error: `Contact not found: ${chatId}` });

        let body;
        try   { body = JSON.parse(await readBody(req)); }
        catch { return jsonRes(res, 400, { error: 'Invalid JSON body' }); }

        const allowed = {};
        if (body.tags     !== undefined) allowed.tags     = body.tags;
        if (body.metadata !== undefined) allowed.metadata = body.metadata;
        if (body.notes    !== undefined) allowed.notes    = body.notes;
        if (body.chatName !== undefined) allowed.chatName = body.chatName;

        if (Object.keys(allowed).length === 0)
            return jsonRes(res, 400, { error: 'No updatable fields provided: tags, metadata, notes, chatName' });

        contacts.update({ chatId }, { $set: { ...allowed, updatedAt: Date.now() } });
        require('./lib/db').db.flush();
        return jsonRes(res, 200, contacts.findOne({ chatId }));
    }

    // GET /media?chatId=...&msgId=...  — descarga adjunto como base64
    if (method === 'GET' && pathname === '/media') {
        const chatId = url.searchParams.get('chatId');
        const msgId  = url.searchParams.get('msgId');
        if (!chatId || !msgId)
            return jsonRes(res, 400, { error: 'Required query params: chatId, msgId' });

        const result = await downloadMedia(cdp, chatId, msgId);
        if (!result.ok)
            return jsonRes(res, 422, { error: 'media_not_available', reason: result.reason, type: result.type });

        if (result.size > CFG.mediaMaxBytes)
            return jsonRes(res, 413, { error: `File too large: ${result.size} bytes (max ${CFG.mediaMaxBytes})` });

        return jsonRes(res, 200, result);
    }

    return jsonRes(res, 404, { error: `Route not found: ${method} ${pathname}` });
}

// ── Webhook dispatcher ─────────────────────────────────────────────────────────
// Tipos que no tienen contenido útil para automatizaciones
const SKIP_TYPES = new Set(['notification', 'e2e_notification', 'gp2', 'revoked', 'protocol']);

// Tipos que tienen adjunto binario descargable
const MEDIA_TYPES = new Set(['image', 'audio', 'ptt', 'video', 'document', 'sticker']);

async function dispatchMessage(cdp, chat, msg) {
    if (chat.isGroup && CFG.ignoreGroups) return;
    if (SKIP_TYPES.has(msg.type)) return;
    if (!msg.body?.trim() && !MEDIA_TYPES.has(msg.type)) return;

    const who = msg.notifyName ? `${chat.chatName} (${msg.notifyName})` : chat.chatName;
    const label = msg.type !== 'chat' ? ` [${msg.type}]` : '';
    log('IN', `${C.bold}${who}${C.reset}${label}: ${msg.caption || msg.body || msg.filename || ''}`);

    if (!CFG.webhookUrl) return;

    // Para adjuntos: intentar descarga si WA_MEDIA_IN_WEBHOOK=true
    let mediaPayload = null;
    if (CFG.mediaInWebhook && MEDIA_TYPES.has(msg.type)) {
        try {
            const dl = await downloadMedia(cdp, chat.chatId, msg.id);
            if (dl.ok && dl.size <= CFG.mediaMaxBytes) {
                mediaPayload = { base64: dl.data, mimetype: dl.mimetype, size: dl.size };
            } else if (!dl.ok) {
                log('WARN', `Media no disponible para descarga: ${dl.reason}`);
            } else {
                log('WARN', `Adjunto omitido del webhook: ${dl.size} bytes supera el límite`);
            }
        } catch (err) {
            log('WARN', `downloadMedia: ${err.message}`);
        }
    }

    const payload = JSON.stringify({
        event:   'message',
        chat:    { chatId: chat.chatId, chatName: chat.chatName, isGroup: chat.isGroup },
        message: {
            id:         msg.id,
            type:       msg.type,
            body:       msg.body       ?? null,
            caption:    msg.caption    ?? null,
            t:          msg.t,
            notifyName: msg.notifyName ?? null,
            mimetype:   msg.mimetype   ?? null,
            filename:   msg.filename   ?? null,
            duration:   msg.duration   ?? null,
            size:       msg.size       ?? null,
            ...(mediaPayload ? { media: mediaPayload } : {}),
        },
    });

    try {
        const ac    = new AbortController();
        const timer = setTimeout(() => ac.abort(), CFG.webhookTimeoutMs);
        const headers = { 'Content-Type': 'application/json' };
        if (CFG.apiKey) headers['x-webhook-key'] = CFG.apiKey;

        const res = await fetch(CFG.webhookUrl, {
            method: 'POST', headers, body: payload, signal: ac.signal,
        });
        clearTimeout(timer);

        if (!res.ok) {
            log('WARN', `Webhook respondió ${res.status} para "${chat.chatName}"`);
            return;
        }

        const ct = res.headers.get('content-type') ?? '';
        if (!ct.includes('application/json')) return;

        const data = await res.json();
        if (typeof data.reply === 'string' && data.reply.trim()) {
            await sendTyping(cdp, chat.chatId, data.reply.length);
            await sendText(cdp, chat.chatId, data.reply);
            log('OUT', `→ ${chat.chatName}: ${data.reply.substring(0, 80)}${data.reply.length > 80 ? '…' : ''}`);
        }
    } catch (err) {
        if (err.name === 'AbortError')
            log('WARN', `Webhook timeout (${CFG.webhookTimeoutMs}ms): "${chat.chatName}"`);
        else
            log('ERR',  `Webhook: ${err.message}`);
    }
}

// ── Main ───────────────────────────────────────────────────────────────────────
async function main() {
    log('INFO', `Conectando a CDP en puerto ${CFG.cdpPort}...`);
    const cdp = await connectToWhatsApp(CFG.cdpPort);
    log('INFO', 'Conectado. Esperando módulos de WhatsApp...');
    await waitForModules(cdp);

    // Snapshot inicial + sync de contactos a la DB
    const snapshot = await getChats(cdp);
    const lastMsgId = loadLastMsgIds();
    snapshot.forEach(c => { if (c.last?.id && !lastMsgId.has(c.chatId)) lastMsgId.set(c.chatId, c.last.id); });
    log('INFO', `Snapshot: ${lastMsgId.size} chats indexados.`);

    const syncStats = syncChats(snapshot);
    log('INFO', `Contactos: ${contacts.count()} en DB (+${syncStats.inserted} nuevos, ${syncStats.updated} actualizados)`);

    // Servidor HTTP
    const server = http.createServer(async (req, res) => {
        try   { await router(req, res, cdp); }
        catch (err) { jsonRes(res, 500, { error: err.message }); }
    });

    server.listen(CFG.port, '127.0.0.1', () => {
        log('INFO', `${C.bold}API activa${C.reset} → http://127.0.0.1:${CFG.port}`);
        if (CFG.apiKey)      log('INFO', 'Auth: x-api-key / Bearer activado');
        if (CFG.webhookUrl)  log('INFO', `Webhook saliente → ${CFG.webhookUrl}`);
        else                 log('WARN', 'WA_WEBHOOK_URL no configurado — mensajes entrantes solo se loguean');
        console.log('-'.repeat(60));
    });

    // Poll loop — corre junto al servidor en el mismo event loop
    while (true) {
        try {
            const chats = await getChats(cdp);
            for (const chat of chats) {
                if (!chat.last) continue;
                if (lastMsgId.get(chat.chatId) === chat.last.id) continue;

                const nuevos = await getNewMessages(cdp, chat.chatId, lastMsgId.get(chat.chatId));
                if (nuevos.length === 0) { lastMsgId.set(chat.chatId, chat.last.id); setLastMsgId(chat.chatId, chat.last.id); continue; }

                let upserted = false;
                for (const msg of nuevos) {
                    if (msg.fromMe) continue;
                    if (!upserted) { upsertContact(chat); upserted = true; }
                    dispatchMessage(cdp, chat, msg).catch(err => log('ERR', err.message));
                }

                // Avanzar al último mensaje realmente leído (no a chat.last del
                // snapshot previo): evita re-dispatch si llegó un msg entre llamadas.
                const lastSeen = nuevos[nuevos.length - 1].id ?? chat.last.id;
                lastMsgId.set(chat.chatId, lastSeen);
                setLastMsgId(chat.chatId, lastSeen);
            }
        } catch (err) { log('ERR', `Poll: ${err.message}`); }

        await sleep(CFG.pollMs);
    }
}

process.on('SIGINT',  () => { console.log('\nDeteniendo API...'); process.exit(0); });
process.on('SIGTERM', () => process.exit(0));
main().catch(err => { log('ERR', err.message); process.exit(1); });

// ── Carga .env sin dependencias externas ──────────────────────────────────────
function loadEnv() {
    const fs   = require('fs');
    const path = require('path');
    const file = path.join(__dirname, '.env');
    if (!fs.existsSync(file)) return;
    fs.readFileSync(file, 'utf8').split('\n').forEach(line => {
        const clean = line.trim();
        if (!clean || clean.startsWith('#')) return;
        const [key, ...rest] = clean.split('=');
        if (key && !(key in process.env)) process.env[key.trim()] = rest.join('=').trim();
    });
}
