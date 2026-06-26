'use strict';
// Pruebas unitarias de la lógica testeable sin WhatsApp/CDP.
// Cubren los fixes de seguridad/robustez: C1 (auth timing-safe), C2 (escape de
// inyección), A1 (escritura atómica), A2 (persistencia de punteros + getNewMessages).
// Ejecutar: npm test
//
// NOTA: son tests unitarios, no end-to-end. El flujo real de envío/recepción,
// el timeout/cierre de CDP contra un socket vivo y la respuesta de los módulos
// internos de WhatsApp sólo se validan corriendo la app contra WhatsApp Desktop.

const { test } = require('node:test');
const assert   = require('node:assert');
const fs       = require('node:fs');
const path     = require('node:path');
const crypto   = require('node:crypto'); // requerido por safeEqual extraído de wa-api.js

const ROOT = path.join(__dirname, '..');

// Extrae una función nombrada del fuente (para funciones internas no exportadas).
function extractFn(file, name) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const m = src.match(new RegExp(`function ${name}\\s*\\([\\s\\S]*?\\n}`));
  if (!m) throw new Error(`no se encontró ${name} en ${file}`);
  return eval(`(${m[0]})`);
}

// ── C2: cdpEscape ────────────────────────────────────────────────────────────
test('cdpEscape escapa comilla doble (anti-breakout)', () => {
  const cdpEscape = extractFn('lib/wa.js', 'cdpEscape');
  assert.ok(!/(^|[^\\])"/.test(cdpEscape('a"b')));
  assert.ok(!/(^|[^\\])"/.test(cdpEscape('");maliciousCode();//')));
});
test('cdpEscape escapa backtick, $ y backslash', () => {
  const cdpEscape = extractFn('lib/wa.js', 'cdpEscape');
  assert.ok(!/(^|[^\\])`/.test(cdpEscape('a`b')));
  assert.strictEqual(cdpEscape('a$b'), 'a\\$b');
  assert.strictEqual(cdpEscape('a\\b'), 'a\\\\b');
});
test('cdpEscape neutraliza saltos de línea', () => {
  const cdpEscape = extractFn('lib/wa.js', 'cdpEscape');
  assert.ok(!cdpEscape('a\nb').includes('\n'));
  assert.ok(!cdpEscape('a\rb').includes('\r'));
});

// ── C1: safeEqual (comparación timing-safe) ──────────────────────────────────
test('safeEqual: iguales → true', () => {
  const safeEqual = extractFn('wa-api.js', 'safeEqual');
  assert.strictEqual(safeEqual('secreto', 'secreto'), true);
});
test('safeEqual: distintos / longitud distinta / vacío → false', () => {
  const safeEqual = extractFn('wa-api.js', 'safeEqual');
  assert.strictEqual(safeEqual('secreto', 'secretX'), false);
  assert.strictEqual(safeEqual('abc', 'abcd'), false);
  assert.strictEqual(safeEqual('', ''), false);
});

// ── A1 + A2: persistencia DB con escritura atómica ───────────────────────────
test('db: setLastMsgId / loadLastMsgIds round-trip y update sin duplicar', () => {
  const db = require(path.join(ROOT, 'lib', 'db.js'));
  db.setLastMsgId('test_chatA@c.us', 'MSG_1');
  db.setLastMsgId('test_chatB@c.us', 'MSG_2');
  let map = db.loadLastMsgIds();
  assert.strictEqual(map.get('test_chatA@c.us'), 'MSG_1');
  assert.strictEqual(map.get('test_chatB@c.us'), 'MSG_2');
  db.setLastMsgId('test_chatA@c.us', 'MSG_3');
  assert.strictEqual(db.loadLastMsgIds().get('test_chatA@c.us'), 'MSG_3');
});
test('db: escritura atómica no deja .tmp huérfanos', () => {
  const dataDir = path.join(ROOT, 'data');
  const tmps = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter(f => f.endsWith('.tmp')) : [];
  assert.strictEqual(tmps.length, 0, `.tmp huérfanos: ${tmps.join(',')}`);
});

// ── A2: getNewMessages (wrapper Node) ────────────────────────────────────────
// cdp mock; discoverModules cachea tras la 1ra llamada exitosa.
test('getNewMessages: parsea array, propaga error y degrada a []', async () => {
  const wa = require(path.join(ROOT, 'lib', 'wa.js'));
  // Primo el cache de módulos.
  await wa.getNewMessages(
    { evaluate: async () => JSON.stringify({ chat: true, send: true }) }, 'prime', null
  ).catch(() => {});
  const mkCdp = (payload) => ({ evaluate: async () => payload });

  const ok = await wa.getNewMessages(
    mkCdp(JSON.stringify([{ id: 'M2', body: 'hola', fromMe: false }])), 'c@c.us', 'M1');
  assert.ok(Array.isArray(ok) && ok.length === 1 && ok[0].id === 'M2');

  await assert.rejects(
    () => wa.getNewMessages(mkCdp(JSON.stringify({ error: 'boom' })), 'x', null),
    /getNewMessages: boom/);

  const empty = await wa.getNewMessages(mkCdp(JSON.stringify({ unexpected: 1 })), 'x', null);
  assert.ok(Array.isArray(empty) && empty.length === 0);
});
