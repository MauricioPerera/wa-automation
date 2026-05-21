#!/usr/bin/env node
/**
 * wa-api.js — API HTTP local para WhatsApp Desktop via CDP.
 *
 * Endpoints:
 *   GET  /status        → estado del servidor
 *   GET  /chats         → lista de chats
 *   GET  /chats/:id     → un chat por chatId
 *   POST /messages      → enviar mensaje { to, text }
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

const http = require('http');
const { connectToWhatsApp }                                        = require('./lib/cdp');
const { waitForModules, getChats, sendText, findChat, sendTyping } = require('./lib/wa');

// ── Configuración ──────────────────────────────────────────────────────────────
const CFG = {
    port:             +(process.env.WA_API_PORT           ?? 3000),
    cdpPort:          +(process.env.WA_CDP_PORT           ?? 9222),
    pollMs:           +(process.env.WA_POLL_MS            ?? 1000),
    apiKey:            process.env.WA_API_KEY             ?? '',
    webhookUrl:        process.env.WA_WEBHOOK_URL         ?? '',
    webhookTimeoutMs: +(process.env.WA_WEBHOOK_TIMEOUT_MS ?? 5000),
    ignoreGroups:      process.env.WA_IGNORE_GROUPS === 'true',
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

function isAuthorized(req) {
    if (!CFG.apiKey) return true;
    const auth = req.headers['authorization'] ?? '';
    const key  = req.headers['x-api-key']    ?? '';
    return auth === `Bearer ${CFG.apiKey}` || key === CFG.apiKey;
}

// ── Router ─────────────────────────────────────────────────────────────────────
async function router(req, res, cdp) {
    if (!isAuthorized(req)) return jsonRes(res, 401, { error: 'Unauthorized' });

    const { pathname } = new URL(req.url, 'http://localhost');
    const method = req.method;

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

    return jsonRes(res, 404, { error: `Route not found: ${method} ${pathname}` });
}

// ── Webhook dispatcher ─────────────────────────────────────────────────────────
async function dispatchMessage(cdp, chat, msg) {
    if (chat.isGroup && CFG.ignoreGroups) return;
    if (msg.type !== 'chat' || !msg.body?.trim()) return;

    const who = msg.notifyName ? `${chat.chatName} (${msg.notifyName})` : chat.chatName;
    log('IN', `${C.bold}${who}${C.reset}: ${msg.body}`);

    if (!CFG.webhookUrl) return;

    const payload = JSON.stringify({
        event:   'message',
        chat:    { chatId: chat.chatId, chatName: chat.chatName, isGroup: chat.isGroup },
        message: {
            id:         msg.id,
            body:       msg.body,
            type:       msg.type,
            t:          msg.t,
            notifyName: msg.notifyName ?? null,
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

    // Snapshot inicial — ignorar mensajes previos al arranque
    const snapshot = await getChats(cdp);
    const lastMsgId = new Map();
    snapshot.forEach(c => { if (c.last?.id) lastMsgId.set(c.chatId, c.last.id); });
    log('INFO', `Snapshot: ${lastMsgId.size} chats indexados.`);

    // Servidor HTTP
    const server = http.createServer(async (req, res) => {
        try   { await router(req, res, cdp); }
        catch (err) { jsonRes(res, 500, { error: err.message }); }
    });

    server.listen(CFG.port, () => {
        log('INFO', `${C.bold}API activa${C.reset} → http://localhost:${CFG.port}`);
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
                if (chat.last.fromMe) { lastMsgId.set(chat.chatId, chat.last.id); continue; }
                if (lastMsgId.get(chat.chatId) === chat.last.id) continue;
                lastMsgId.set(chat.chatId, chat.last.id);
                dispatchMessage(cdp, chat, chat.last).catch(err => log('ERR', err.message));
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
