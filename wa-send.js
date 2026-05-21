#!/usr/bin/env node
/**
 * wa-send.js — Envía mensajes de WhatsApp via CDP.
 * Uso:
 *   node wa-send.js --list
 *   node wa-send.js "Nombre o grupo" "Mensaje"
 *   node wa-send.js 549XXXXXXXXXX "Mensaje"
 *   node wa-send.js --port=9223 "Nombre" "Mensaje"
 */
'use strict';

loadEnv();

const { connectToWhatsApp }            = require('./lib/cdp');
const { waitForModules, getChats, sendText, findChat } = require('./lib/wa');

const args     = process.argv.slice(2);
const port     = +(args.find(a => a.startsWith('--port='))?.split('=')[1]
               ?? process.env.WA_CDP_PORT ?? 9222);
const listOnly = args.includes('--list');
const [to, message] = args.filter(a => !a.startsWith('--'));

if (!listOnly && (!to || !message)) {
    console.error('Uso:  node wa-send.js <destino> "<mensaje>"');
    console.error('      node wa-send.js --list');
    process.exit(1);
}

(async () => {
    const cdp = await connectToWhatsApp(port);
    await waitForModules(cdp);

    if (listOnly) {
        const chats = await getChats(cdp);
        cdp.close();
        console.log(`\n${'ID'.padEnd(30)} ${'Nombre'.padEnd(30)} ${'Tipo'.padEnd(12)} No leidos`);
        console.log('-'.repeat(80));
        chats.forEach(c => {
            const unread = (c.last && !c.last.fromMe) ? '' : '';
            console.log(
                (c.chatId ?? '').padEnd(30),
                (c.chatName ?? '').substring(0, 28).padEnd(30),
                (c.isGroup ? 'grupo' : 'individual').padEnd(12),
            );
        });
        return;
    }

    const chat = await findChat(cdp, to);
    if (!chat) {
        console.error(`Chat no encontrado: "${to}"`);
        console.error('Usa --list para ver los chats disponibles.');
        cdp.close(); process.exit(1);
    }

    console.log(`Enviando a "${chat.chatName}": ${message}`);
    await sendText(cdp, chat.chatId, message);
    cdp.close();
    console.log(`✓ Enviado a ${chat.chatName}: "${message}"`);
})().catch(err => { console.error('Error:', err.message); process.exit(1); });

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
