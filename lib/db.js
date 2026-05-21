'use strict';

const path     = require('path');
const { DocStore } = require('./js-doc-store');

const DB_DIR = path.join(__dirname, '..', 'data');
const db     = new DocStore(DB_DIR);

const contacts = db.collection('contacts');

// Índice único sobre chatId para upserts O(1)
try { contacts.createIndex('chatId', { unique: true }); } catch {}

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

module.exports = { db, contacts, upsertContact, syncChats };
