'use strict';

const http = require('http');

/**
 * Conecta al puerto CDP y devuelve un CdpClient listo para usar.
 * @param {number} port Puerto CDP (default 9222)
 */
async function connectToWhatsApp(port = 9222) {
    const targets = await new Promise((resolve, reject) => {
        http.get(`http://localhost:${port}/json`, res => {
            let d = ''; res.on('data', c => d += c);
            res.on('end', () => resolve(JSON.parse(d)));
        }).on('error', err => reject(new Error(
            `No se pudo conectar a CDP en el puerto ${port}.\n` +
            `Ejecuta start-cdp.ps1 primero.\nError: ${err.message}`
        )));
    });

    const target = targets.find(t => t.type === 'page' && t.url.includes('whatsapp'))
                ?? targets.find(t => t.type === 'page');
    if (!target) throw new Error('No se encontró target WhatsApp en CDP.');

    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    return client;
}

class CdpClient {
    constructor(wsUrl) {
        this.wsUrl       = wsUrl;
        this.ws          = null;
        this.pending     = new Map();
        this.nextId      = 1;
        this.sendTimeout = 30000; // ms; 0 desactiva el timeout de send()
    }

    connect() {
        this.ws = new WebSocket(this.wsUrl);
        return new Promise((resolve, reject) => {
            this.ws.addEventListener('open', resolve);
            this.ws.addEventListener('error', e => reject(new Error(`WS: ${e.message ?? e}`)));
        }).then(() => {
            this.ws.addEventListener('message', event => {
                const msg = JSON.parse(event.data);
                const entry = this.pending.get(msg.id);
                if (entry) {
                    this.pending.delete(msg.id);
                    if (entry.timer) clearTimeout(entry.timer);
                    entry.cb(msg);
                }
            });
            // Si CDP cae tras conectar: rechazar TODAS las promesas pendientes
            // para que ninguna cuelgue para siempre y el caller pueda reaccionar.
            const failAll = (reason) => {
                for (const [, entry] of this.pending) {
                    if (entry.timer) clearTimeout(entry.timer);
                    entry.cb({ __failed: reason });
                }
                this.pending.clear();
            };
            this.ws.addEventListener('close', () => failAll(new Error('CDP connection closed')));
            this.ws.addEventListener('error', e => failAll(
                new Error(`CDP connection error: ${e?.message ?? e}`)
            ));
        });
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const entry = { cb: null, timer: null };
            entry.cb = (msg) => {
                if (msg && msg.__failed) reject(msg.__failed);
                else if (msg?.error) reject(new Error(JSON.stringify(msg.error)));
                else resolve(msg?.result);
            };
            this.pending.set(id, entry);
            if (this.sendTimeout > 0) {
                entry.timer = setTimeout(() => {
                    if (this.pending.has(id)) {
                        this.pending.delete(id);
                        reject(new Error(`CDP send timeout: ${method} (>${this.sendTimeout}ms)`));
                    }
                }, this.sendTimeout);
            }
            try {
                this.ws.send(JSON.stringify({ id, method, params }));
            } catch (err) {
                // send() síncrono falló (ej. socket no OPEN): limpiar para no
                // dejar la entrada ni el timer colgando (fuga con sendTimeout=0).
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                reject(err);
            }
        });
    }

    async evaluate(expression, awaitPromise = false) {
        const result = await this.send('Runtime.evaluate', {
            expression, awaitPromise, returnByValue: true,
        });
        if (result?.result?.subtype === 'error') throw new Error(result.result.description);
        return result?.result?.value;
    }

    close() { this.ws?.close(); }
}

module.exports = { CdpClient, connectToWhatsApp };
