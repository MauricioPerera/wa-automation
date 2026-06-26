'use strict';

const path     = require('path');
const { DocStore } = require('./js-doc-store');

const DB_DIR = path.join(__dirname, '..', 'data');
const db     = new DocStore(DB_DIR);

const contacts = db.collection('contacts');
const lastMsgIds = db.collection('lastMsgIds');

// Índice único sobre chatId para upserts O(1)
try { contacts.createIndex('chatId', { unique: true }); } catch {}
try { lastMsgIds.createIndex('chatId', { unique: true }); } catch {}

/**
 * Carga el último id de mensaje procesado por chat (persistido en disco).
 * Devuelve un Map(chatId → msgId) para sembrar el estado del poll loop.
 */
function loadLastMsgIds() {
    const map = new Map();
    try { lastMsgIds.find({}).toArray().forEach(d => { if (d.chatId && d.msgId) map.set(d.chatId, d.msgId); }); }
    catch {}
    return map;
}

/**
 * Persiste el último id de mensaje visto para un chat (deduplicación tras reinicio).
 */
function setLastMsgId(chatId, msgId) {
    const existing = lastMsgIds.findOne({ chatId });
    if (existing) lastMsgIds.update({ chatId }, { $set: { msgId, updatedAt: Date.now() } });
    else lastMsgIds.insert({ chatId, msgId, updatedAt: Date.now() });
    db.flush();
}

/**
 * Inserta o actualiza un contacto a partir de un objeto chat de WhatsApp.
 * Preserva campos personalizados (tags, metadata, notes) en actualizaciones.
 *
 * @param {{ chatId, chatName, isGroup, last }} chat
 */
function upsertContact(chat) {
    const now      = Date.now();
    const existing = contacts.findOne({ chatId: chat.chatId });

    if (existing) {
        contacts.update({ chatId: chat.chatId }, {
            $set: {
                chatName:        chat.chatName,
                isGroup:         chat.isGroup,
                updatedAt:       now,
                ...(chat.last ? {
                    lastSeen:        chat.last.t ?? now,
                    lastMessageBody: chat.last.body ?? '',
                } : {}),
            },
        });
    } else {
        contacts.insert({
            chatId:          chat.chatId,
            chatName:        chat.chatName,
            isGroup:         !!chat.isGroup,
            firstSeenAt:     now,
            updatedAt:       now,
            lastSeen:        chat.last?.t ?? now,
            lastMessageBody: chat.last?.body ?? '',
            tags:            [],
            metadata:        {},
        });
    }

    db.flush();
}

/**
 * Sincroniza todos los chats de WhatsApp con la base de datos local.
 * Llama a upsertContact para cada chat.
 *
 * @param {Array} chats  Resultado de getChats(cdp)
 * @returns {{ inserted: number, updated: number }}
 */
function syncChats(chats) {
    let inserted = 0;
    let updated  = 0;

    for (const chat of chats) {
        if (!chat.chatId) continue;
        const exists = contacts.findOne({ chatId: chat.chatId });
        upsertContact(chat);
        if (exists) updated++; else inserted++;
    }

    return { inserted, updated };
}

module.exports = { db, contacts, upsertContact, syncChats, loadLastMsgIds, setLastMsgId };
