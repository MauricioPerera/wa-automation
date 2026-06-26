'use strict';

/**
 * Wrappers sobre los módulos internos de WhatsApp Web.
 * Los nombres de módulo (WAWeb*) son del lado del servidor (web.whatsapp.com)
 * y se comparten entre todas las instalaciones en la misma versión.
 * Si una versión nueva de WhatsApp cambia los nombres, se redescubren automáticamente.
 */

// Nombres conocidos para esta versión — se intentan primero
const KNOWN = {
    chatCollection:  'WAWebChatCollection',
    sendTextMsg:     'WAWebSendTextMsgChatAction',
    chatState:       'WAWebChatStateBridge',
};

// Cache de nombres descubiertos (por sesión CDP)
let discovered = null;

/**
 * Escapa un string de usuario para interpolarlo seguro dentro de JS inyectado
 * vía Runtime.evaluate (contextos backtick y comillas dobles).
 */
function cdpEscape(s) {
    return String(s)
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$/g, '\\$')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
}

/**
 * Verifica que los módulos esenciales estén disponibles.
 * Reintenta hasta maxAttempts veces con 1s de espera entre intentos.
 */
async function waitForModules(cdp, maxAttempts = 20) {
    for (let i = 0; i < maxAttempts; i++) {
        const ok = await cdp.evaluate(
            `typeof window.require !== "undefined" && !!window.require("${KNOWN.chatCollection}")`
        );
        if (ok) return;
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('WhatsApp Web no cargó los módulos a tiempo.');
}

/**
 * Redescubre módulos si los nombres conocidos dejan de funcionar.
 * Descarga los scripts de WhatsApp y busca nuevos nombres.
 */
async function discoverModules(cdp) {
    if (discovered) return discovered;

    // Primero probar los nombres conocidos
    const test = await cdp.evaluate(`(function(){
        try {
            return JSON.stringify({
                chat: !!window.require("${KNOWN.chatCollection}"),
                send: !!window.require("${KNOWN.sendTextMsg}")
            });
        } catch(e) { return JSON.stringify({ error: e.message }); }
    })()`);
    const result = JSON.parse(test ?? '{}');

    if (result.chat && result.send) {
        discovered = KNOWN;
        return discovered;
    }

    // Si fallaron, buscar en los scripts cargados
    console.warn('[wa] Módulos conocidos no disponibles. Redescubriendo...');
    const https = require('https');

    const scriptUrls = JSON.parse(await cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('script[src]')]
            .map(s=>s.src).filter(s=>s.includes('whatsapp')&&s.endsWith('.js')))`
    ) ?? '[]');

    const allIds = new Set();
    for (const url of scriptUrls.slice(0, 10)) {
        const src = await new Promise(r => {
            https.get(url, res => {
                let b = ''; res.on('data', c => b += c); res.on('end', () => r(b));
            }).on('error', () => r(''));
        });
        (src.match(/WAWeb[A-Za-z0-9]+/g) ?? []).forEach(id => allIds.add(id));
    }

    // Probar cada ID y buscar los que tienen las funciones que necesitamos
    const findJs = `(function(){
        const ids = ${JSON.stringify([...allIds])};
        const res = {};
        for (const id of ids) {
            try {
                const m = window.require(id);
                if (!m) continue;
                const keys = Object.keys(m);
                if (keys.includes('ChatCollection') || keys.includes('ChatCollectionImpl'))
                    res.chatCollection = id;
                if (keys.includes('sendTextMsgToChat'))
                    res.sendTextMsg = id;
                if (keys.includes('sendChatStateComposing'))
                    res.chatState = id;
            } catch {}
        }
        return JSON.stringify(res);
    })()`;

    const found = JSON.parse(await cdp.evaluate(findJs) ?? '{}');
    if (!found.chatCollection || !found.sendTextMsg) {
        throw new Error('No se encontraron los módulos de WhatsApp. La versión puede haber cambiado.');
    }

    console.log(`[wa] Módulos redescubiertos: ${JSON.stringify(found)}`);
    discovered = found;
    return discovered;
}

/**
 * Obtiene todos los chats con su último mensaje.
 */
async function getChats(cdp) {
    const mods = await discoverModules(cdp);
    const raw  = await cdp.evaluate(`(function(){
        try {
            const { ChatCollection } = window.require("${mods.chatCollection}");
            return JSON.stringify(ChatCollection.getModelsArray().map(chat => {
                const last = chat.msgs?.last?.();
                return {
                    chatId:   chat.id?._serialized,
                    chatName: chat.name ?? chat.formattedTitle ?? chat.id?.user ?? chat.id?._serialized,
                    isGroup:  !!chat.isGroup,
                    last: last ? {
                        id:         last.id?._serialized,
                        body:       last.body ?? '',
                        type:       last.type ?? 'chat',
                        fromMe:     !!last.id?.fromMe,
                        t:          last.t,
                        notifyName: last.notifyName ?? '',
                        mimetype:   last.mimetype   ?? null,
                        filename:   last.filename   ?? null,
                        caption:    last.caption    ?? null,
                        duration:   last.duration   ?? null,
                        size:       last.size       ?? null,
                    } : null
                };
            }));
        } catch(e) { return JSON.stringify({ error: e.message }); }
    })()`);
    const data = JSON.parse(raw ?? '{}');
    if (data.error) throw new Error(`getChats: ${data.error}`);
    return data;
}

/**
 * Envía un mensaje de texto a un chat por su ID serializado.
 */
async function sendText(cdp, chatId, text) {
    const mods      = await discoverModules(cdp);
    const safe      = cdpEscape(text);
    const safeChat  = cdpEscape(chatId);
    const raw  = await cdp.evaluate(`(async function(){
        try {
            const { ChatCollection }    = window.require("${mods.chatCollection}");
            const { sendTextMsgToChat } = window.require("${mods.sendTextMsg}");
            const chat = ChatCollection.get("${safeChat}");
            if (!chat) return JSON.stringify({ error: "chat not found: ${safeChat}" });
            await sendTextMsgToChat(chat, \`${safe}\`);
            return JSON.stringify({ ok: true });
        } catch(e) { return JSON.stringify({ error: e.message }); }
    })()`, true);
    const result = JSON.parse(raw ?? '{}');
    if (!result.ok) throw new Error(result.error ?? 'Error al enviar mensaje');
}

/**
 * Busca un chat por nombre o número de teléfono.
 * Devuelve el objeto chat { chatId, chatName, isGroup } o null.
 */
async function findChat(cdp, query) {
    const chats   = await getChats(cdp);
    const isPhone = /^\+?[\d\s\-()+]+$/.test(query);
    const q       = query.toLowerCase().replace(/[^0-9a-záéíóúüñ\s]/gi, '');

    return chats.find(c => {
        if (isPhone) {
            const phone = query.replace(/[^0-9]/g, '');
            return c.chatId?.includes(phone);
        }
        return (c.chatName ?? '').toLowerCase().includes(q);
    }) ?? null;
}

/**
 * Simula el indicador "escribiendo..." durante un tiempo proporcional
 * a la longitud del mensaje, con variación aleatoria para parecer humano.
 *
 * Velocidad de tipeo simulada: ~40-70 palabras por minuto.
 */
async function sendTyping(cdp, chatId, textLength) {
    const mods = await discoverModules(cdp);

    // Sin módulo de estado: silencioso, no bloquea
    if (!mods.chatState) return;

    // Tiempo de tipeo: ~35ms por carácter + ruido aleatorio (±40%)
    const base  = Math.max(800, textLength * 35);
    const noise = base * (0.6 + Math.random() * 0.8);
    const delay = Math.min(Math.round(noise), 6000); // máx 6s

    const js = `(async function(){
        try {
            const { ChatCollection }         = window.require("${mods.chatCollection}");
            const { sendChatStateComposing,
                    sendChatStatePaused }     = window.require("${mods.chatState}");
            const chat = ChatCollection.get("${cdpEscape(chatId)}");
            if (!chat) return;
            await sendChatStateComposing(chat);
            await new Promise(r => setTimeout(r, ${delay}));
            await sendChatStatePaused(chat);
        } catch {}
    })()`;

    await cdp.evaluate(js, true);
}

/**
 * Descarga el adjunto de un mensaje y lo devuelve como data URL base64.
 *
 * Flujo:
 *   1. Busca el mensaje en chat.msgs._models por ID serializado.
 *   2. Si el blob ya está en memoria (msg.mediaData.blob), lo usa directamente.
 *   3. Si no, intenta msg.downloadMedia() para forzar la descarga.
 *   4. Lee el blob con FileReader y devuelve { ok, data, mimetype, size, type, filename }.
 *
 * Si el blob no está disponible (ej: mensaje antiguo no cargado), devuelve { ok: false, reason }.
 */
async function downloadMedia(cdp, chatId, msgId) {
    const mods     = await discoverModules(cdp);
    const safeId   = cdpEscape(msgId);
    const safeChat = cdpEscape(chatId);

    const js = `(async function(){
        try {
            const { ChatCollection } = window.require("${mods.chatCollection}");
            const chat = ChatCollection.get("${safeChat}");
            if (!chat) return JSON.stringify({ error: "chat not found" });

            const models = chat.msgs?._models ?? [];
            const msg = models.find(m => m.id?._serialized === \`${safeId}\`);
            if (!msg) return JSON.stringify({ error: "message not found" });

            // mediaBlob es el getter MobX correcto; __x_mediaBlob es la propiedad interna
            let blob = msg.mediaData?.mediaBlob;
            if (!blob && typeof msg.downloadMedia === 'function') {
                try { await msg.downloadMedia({ downloadEvenIfExpensive: true, isUserInitiated: true }); } catch(_) {}
                blob = msg.mediaData?.mediaBlob;
            }

            if (!blob) {
                const reason = msg.mediaData?.mediaKey ? "download_failed" : "mediakey_expired";
                return JSON.stringify({ ok: false, reason, type: msg.type, mimetype: msg.mimetype ?? null });
            }

            // Usar convertToDataURI de WAWebMediaUtils si está disponible, sino FileReader
            try {
                const { convertToDataURI } = window.require("WAWebMediaUtils");
                const dataUri = await convertToDataURI(blob);
                return JSON.stringify({ ok: true, data: dataUri, mimetype: blob.type || msg.mimetype || null, size: blob.size, type: msg.type, filename: msg.filename ?? null });
            } catch(_) {}

            return await new Promise(resolve => {
                const reader = new FileReader();
                reader.onload  = () => resolve(JSON.stringify({
                    ok:       true,
                    data:     reader.result,
                    mimetype: blob.type || msg.mimetype || null,
                    size:     blob.size,
                    type:     msg.type,
                    filename: msg.filename ?? null,
                }));
                reader.onerror = () => resolve(JSON.stringify({ error: "read_error" }));
                reader.readAsDataURL(blob);
            });
        } catch(e) { return JSON.stringify({ error: e.message }); }
    })()`;

    const raw    = await cdp.evaluate(js, true);
    const result = JSON.parse(raw ?? '{}');
    if (result.error) throw new Error(`downloadMedia: ${result.error}`);
    return result;
}

/**
 * Devuelve los mensajes NUEVOS de un chat (posteriores a lastMsgId) en orden
 * cronológico ascendente, con el MISMO shape que el `last` de getChats.
 *
 * LÍMITE: chat.msgs._models solo contiene los mensajes cargados en memoria por
 * WhatsApp Web. Mensajes no cargados (chat sin abrir / app en segundo plano /
 * historial antiguo purgado) pueden NO aparecer aquí aunque existan en el chat.
 *
 * - Si lastMsgId es null/undefined o no está en _models: devuelve SOLO el último
 *   mensaje (array de 0 o 1 elemento) — NO reproduce todo el historial cargado.
 * - Si el chat no existe: devuelve [].
 */
async function getNewMessages(cdp, chatId, lastMsgId) {
    const mods     = await discoverModules(cdp);
    const safeChat = cdpEscape(chatId);

    const js = `(function(){
        try {
            const { ChatCollection } = window.require("${mods.chatCollection}");
            const chat = ChatCollection.get("${safeChat}");
            if (!chat) return JSON.stringify([]);

            const models = chat.msgs?._models ?? [];
            const map = m => ({
                id:         m.id?._serialized,
                body:       m.body ?? '',
                type:       m.type ?? 'chat',
                fromMe:     !!m.id?.fromMe,
                t:          m.t,
                notifyName: m.notifyName ?? '',
                mimetype:   m.mimetype   ?? null,
                filename:   m.filename   ?? null,
                caption:    m.caption    ?? null,
                duration:   m.duration   ?? null,
                size:       m.size       ?? null,
            });

            const lastId = ${JSON.stringify(lastMsgId == null ? null : lastMsgId)};
            let idx = -1;
            if (lastId != null) {
                for (let i = 0; i < models.length; i++) {
                    if (models[i].id?._serialized === lastId) { idx = i; break; }
                }
            }

            // lastMsgId null/no encontrado → solo el último (0 o 1), sin replay
            if (idx < 0) {
                const last = models[models.length - 1];
                return JSON.stringify(last ? [map(last)] : []);
            }

            return JSON.stringify(models.slice(idx + 1).map(map));
        } catch(e) { return JSON.stringify({ error: e.message }); }
    })()`;

    const raw = await cdp.evaluate(js, true);
    const data = JSON.parse(raw ?? '{}');
    if (data.error) throw new Error(`getNewMessages: ${data.error}`);
    return Array.isArray(data) ? data : [];
}

module.exports = { waitForModules, discoverModules, getChats, getNewMessages, sendText, findChat, sendTyping, downloadMedia };
