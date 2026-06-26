#!/usr/bin/env node
/**
 * wa-bot.js — Bot que recibe y responde mensajes de WhatsApp automáticamente.
 *
 * Modos (WA_MODE):
 *   echo  → repite el mensaje recibido
 *   rules → responde por palabras clave (wa-bot-rules.json)
 *   ai    → respuestas con Claude (requiere ANTHROPIC_API_KEY)
 *
 * Variables de entorno (también se leen desde .env):
 *   WA_MODE, WA_CDP_PORT, WA_POLL_MS, WA_REPLY_DELAY_MS,
 *   WA_IGNORE_GROUPS, WA_SYSTEM_PROMPT, ANTHROPIC_API_KEY
 */
'use strict';

loadEnv();

const fs   = require('fs');
const path = require('path');
const { connectToWhatsApp }                          = require('./lib/cdp');
const { waitForModules, getChats, getNewMessages, sendText, sendTyping } = require('./lib/wa');
const { loadLastMsgIds, setLastMsgId }               = require('./lib/db');

// ── Configuración ──────────────────────────────────────────────────────────────
const CFG = {
    port:         +(process.env.WA_CDP_PORT      ?? 9222),
    pollMs:       +(process.env.WA_POLL_MS        ?? 1000),
    replyDelayMs: +(process.env.WA_REPLY_DELAY_MS ?? 800),
    ignoreGroups:   process.env.WA_IGNORE_GROUPS === 'true',
    mode:           process.env.WA_MODE ?? (process.env.ANTHROPIC_API_KEY ? 'ai' : 'echo'),
    anthropicKey:   process.env.ANTHROPIC_API_KEY ?? '',
    systemPrompt:   process.env.WA_SYSTEM_PROMPT
        ?? 'Eres un asistente de WhatsApp. Responde de forma breve y amigable en el idioma del usuario. Máximo 3 oraciones.',
    aiModel:        'claude-haiku-4-5-20251001',
    aiMaxTokens:    300,
    aiHistoryLen:   10,
    rulesFile:      path.join(__dirname, 'wa-bot-rules.json'),
};

// ── Logger ─────────────────────────────────────────────────────────────────────
const C = { reset:'\x1b[0m', green:'\x1b[32m', cyan:'\x1b[36m', yellow:'\x1b[33m', red:'\x1b[31m', gray:'\x1b[90m', bold:'\x1b[1m' };
function log(level, msg) {
    const ts    = new Date().toLocaleTimeString();
    const color = { INFO:C.cyan, RECV:C.green, SEND:C.yellow, WARN:C.yellow, ERR:C.red }[level] ?? C.reset;
    console.log(`${C.gray}[${ts}]${C.reset} ${color}${C.bold}${level}${C.reset} ${msg}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Handlers ───────────────────────────────────────────────────────────────────
function echoHandler(_chat, msg) {
    return `[echo] ${msg.body}`;
}

let _config = null;
function loadConfig() {
    if (_config) return _config;
    try { _config = JSON.parse(fs.readFileSync(CFG.rulesFile, 'utf8')); }
    catch { _config = { contacts: [], defaults: {}, rules: [], defaultReply: null, ignoreContacts: [] }; }
    return _config;
}

/**
 * Determina el modo y systemPrompt para un chat dado.
 * Orden de prioridad:
 *   1. ignoreContacts (backward compat) → null
 *   2. Entrada en contacts[] con match + type
 *   3. defaults.individual / defaults.group
 *   4. CFG.mode (variable de entorno WA_MODE)
 * Retorna null si el contacto debe ser ignorado.
 */
function getContactMode(chat) {
    const cfg  = loadConfig();
    const name = (chat.chatName ?? '').toLowerCase();

    const ignored = cfg.ignoreContacts ?? [];
    if (ignored.some(c => name.includes(c.toLowerCase()))) return null;

    const contacts = cfg.contacts ?? [];
    const entry = contacts.find(c => {
        if (!name.includes(c.match.toLowerCase())) return false;
        if (!c.type || c.type === 'any') return true;
        return c.type === 'group' ? chat.isGroup : !chat.isGroup;
    });

    if (entry) {
        if (entry.mode === 'ignore') return null;
        return { mode: entry.mode ?? CFG.mode, systemPrompt: entry.systemPrompt ?? CFG.systemPrompt };
    }

    const defaults = cfg.defaults ?? {};
    const mode = chat.isGroup
        ? (defaults.group     ?? CFG.mode)
        : (defaults.individual ?? CFG.mode);
    if (mode === 'ignore') return null;
    return { mode, systemPrompt: CFG.systemPrompt };
}

function rulesHandler(chat, msg) {
    const { rules = [], defaultReply = null } = loadConfig();
    const body    = msg.body.toLowerCase().trim();
    const matched = rules.find(r => body.includes(r.match.toLowerCase()));
    if (!matched) return defaultReply ?? null;

    return matched.reply
        .replace('{{TIME}}', new Date().toLocaleTimeString('es-AR'))
        .replace('{{DATE}}', new Date().toLocaleDateString('es-AR', { weekday:'long', year:'numeric', month:'long', day:'numeric' }));
}

const conversations = new Map(); // chatId → [{role,content}]
async function aiHandler(chat, msg, systemPrompt) {
    if (!CFG.anthropicKey) throw new Error('ANTHROPIC_API_KEY no configurado en .env');
    systemPrompt = systemPrompt ?? CFG.systemPrompt;

    if (!conversations.has(chat.chatId)) conversations.set(chat.chatId, []);
    const history = conversations.get(chat.chatId);
    history.push({ role: 'user', content: msg.body });
    while (history.length > CFG.aiHistoryLen) history.shift();

    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
            'Content-Type':      'application/json',
            'x-api-key':         CFG.anthropicKey,
            'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
            model:      CFG.aiModel,
            max_tokens: CFG.aiMaxTokens,
            system:     systemPrompt,
            messages:   history,
        }),
    });
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).substring(0, 200)}`);
    const data  = await res.json();
    const reply = data.content[0].text;
    history.push({ role: 'assistant', content: reply });
    return reply;
}

// ── Bot ────────────────────────────────────────────────────────────────────────
class Bot {
    constructor() { this.cdp = null; this.running = false; this.lastMsgId = new Map(); }

    async start() {
        log('INFO', `Conectando a CDP en puerto ${CFG.port}...`);
        this.cdp = await connectToWhatsApp(CFG.port);
        log('INFO', 'Conectado. Esperando módulos de WhatsApp...');
        await waitForModules(this.cdp);

        // Snapshot inicial — no responder mensajes viejos
        const chats = await getChats(this.cdp);
        this.lastMsgId = loadLastMsgIds();
        chats.forEach(c => { if (c.last?.id && !this.lastMsgId.has(c.chatId)) this.lastMsgId.set(c.chatId, c.last.id); });
        log('INFO', `Snapshot: ${this.lastMsgId.size} chats indexados.`);

        log('INFO', `${C.bold}Bot activo${C.reset} | modo: ${C.bold}${CFG.mode}${C.reset} | poll: ${CFG.pollMs}ms | grupos: ${CFG.ignoreGroups ? 'ignorados' : 'activos'}`);
        if (CFG.mode === 'ai') log('INFO', `Modelo AI: ${CFG.aiModel}`);
        console.log('-'.repeat(60));

        this.running = true;
        while (this.running) {
            await this.poll();
            await sleep(CFG.pollMs);
        }
    }

    async poll() {
        let chats;
        try { chats = await getChats(this.cdp); }
        catch (err) { log('ERR', `Poll: ${err.message}`); return; }

        for (const chat of chats) {
            if (!chat.last) continue;
            if (this.lastMsgId.get(chat.chatId) === chat.last.id) continue;

            const nuevos = await getNewMessages(this.cdp, chat.chatId, this.lastMsgId.get(chat.chatId));
            if (nuevos.length === 0) { this.lastMsgId.set(chat.chatId, chat.last.id); setLastMsgId(chat.chatId, chat.last.id); continue; }

            for (const msg of nuevos) {
                if (msg.fromMe) continue;
                this.handleMessage(chat, msg).catch(err => log('ERR', err.message));
            }

            // Avanzar al último mensaje realmente leído (no a chat.last del
            // snapshot previo): evita re-dispatch si llegó un msg entre llamadas.
            const lastSeen = nuevos[nuevos.length - 1].id ?? chat.last.id;
            this.lastMsgId.set(chat.chatId, lastSeen);
            setLastMsgId(chat.chatId, lastSeen);
        }
    }

    async handleMessage(chat, msg) {
        if (chat.isGroup && CFG.ignoreGroups) return;
        if (msg.type !== 'chat' || !msg.body?.trim()) return;

        const contact = getContactMode(chat);
        if (!contact) return;

        const who = msg.notifyName ? `${chat.chatName} (${msg.notifyName})` : chat.chatName;
        log('RECV', `${C.bold}${who}${C.reset} [${contact.mode}]: ${msg.body}`);

        await sleep(CFG.replyDelayMs + Math.random() * 500);

        let reply = null;
        try {
            if      (contact.mode === 'ai')    reply = await aiHandler(chat, msg, contact.systemPrompt);
            else if (contact.mode === 'rules') reply = rulesHandler(chat, msg);
            else                               reply = echoHandler(chat, msg);
        } catch (err) { log('ERR', `Handler (${contact.mode}): ${err.message}`); return; }

        if (!reply) { log('INFO', `Sin respuesta para: "${msg.body.substring(0, 40)}"`); return; }

        try {
            // Mostrar "escribiendo..." proporcional a la longitud de la respuesta
            log('INFO', `Escribiendo (${reply.length} chars)...`);
            await sendTyping(this.cdp, chat.chatId, reply.length);
            await sendText(this.cdp, chat.chatId, reply);
            log('SEND', `→ ${chat.chatName}: ${reply.substring(0, 80)}${reply.length > 80 ? '…' : ''}`);
        } catch (err) { log('ERR', `Envío: ${err.message}`); }
    }

    stop() { this.running = false; this.cdp?.close(); log('INFO', 'Bot detenido.'); }
}

// ── Entry point ────────────────────────────────────────────────────────────────
const bot = new Bot();
process.on('SIGINT',  () => { bot.stop(); process.exit(0); });
process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
bot.start().catch(err => { log('ERR', err.message); process.exit(1); });

// ── Carga .env sin dependencias externas ──────────────────────────────────────
function loadEnv() {
    const envFile = path.join(__dirname, '.env');
    if (!fs.existsSync(envFile)) return;
    fs.readFileSync(envFile, 'utf8').split('\n').forEach(line => {
        const clean = line.trim();
        if (!clean || clean.startsWith('#')) return;
        const [key, ...rest] = clean.split('=');
        if (key && !(key in process.env)) process.env[key.trim()] = rest.join('=').trim();
    });
}
