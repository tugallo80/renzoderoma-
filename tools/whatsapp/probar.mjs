// Pruebas de functions/whatsapp/historial.js. Base FALSA en memoria que, como Realtime Database, rechaza cualquier
// valor undefined. Sin IA, sin red, sin costo. Uso: cd tools/whatsapp && npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('../../functions/whatsapp/historial.js');

function tieneUndefined(v, ruta = '') {
    if (v === undefined) return ruta || '(raíz)';
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { const r = tieneUndefined(x, `${ruta}.${k}`); if (r) return r; }
    return null;
}
function baseFalsa() {
    const escrito = { push: [], update: [] };
    const db = {
        ref: (ruta) => ({
            push: async (v) => { const u = tieneUndefined(v); if (u) throw new Error(`push failed: values argument contains undefined in property '${ruta}${u}'`); escrito.push.push({ ruta, v }); },
            update: async (v) => { const u = tieneUndefined(v); if (u) throw new Error(`update failed: values argument contains undefined in property '${ruta}${u}'`); escrito.update.push({ ruta, v }); },
        }),
    };
    return { db, escrito };
}

let pasaron = 0;
const prueba = async (nombre, fn) => { await fn(); pasaron++; console.log('✔', nombre); };

await prueba('mensaje sin profile.name (nombre y rol undefined): se guarda igual', async () => {
    const { db, escrito } = baseFalsa();
    await H.guardarHistorial(db, '59170000001', 'Hola', 'Hola, ¿en qué te ayudo?', undefined, undefined);
    assert.equal(escrito.push.length, 2);
    const meta = escrito.update[0].v;
    assert.equal(meta.nombre, null);
    assert.equal(meta.rol, null);
    assert.equal(meta.ultimoMensaje, 'Hola');
});

await prueba('así como estaba antes (nombre undefined en meta) la base falsa lo rechaza', async () => {
    const { db } = baseFalsa();
    await assert.rejects(db.ref('/whatsapp_historial/1/meta').update({ nombre: undefined, rol: 'ADMIN' }), /contains undefined in property '\/whatsapp_historial\/1\/meta\.nombre'/);
});

await prueba('textos undefined o null quedan vacíos (push y meta)', async () => {
    const { db, escrito } = baseFalsa();
    await H.guardarHistorial(db, '59170000002', undefined, null, 'Renzo', 'ADMIN');
    assert.deepEqual(escrito.push.map((p) => p.v.text), ['', '']);
    assert.equal(escrito.update[0].v.ultimaRespuesta, '');
    assert.equal(escrito.update[0].v.nombre, 'Renzo');
});

await prueba('ningún campo de meta queda undefined en ningún caso', async () => {
    for (const nombre of [undefined, null, '', 'Ana'])
        for (const rol of [undefined, null, '', 'CLIENTE']) {
            const m = H.metaHistorial({ nombre, rol, textUser: undefined, textBot: undefined, ts: 1 });
            assert.equal(tieneUndefined(m), null, JSON.stringify({ nombre, rol }));
            assert.deepEqual(Object.keys(m).sort(), ['nombre', 'rol', 'ultimaInteraccion', 'ultimaRespuesta', 'ultimoMensaje']);
        }
});

await prueba('sinUndefined limpia objetos anidados y arrays', async () => {
    assert.deepEqual(H.sinUndefined({ a: 1, b: undefined, c: { d: undefined, e: [1, undefined, 2] } }), { a: 1, c: { e: [1, 2] } });
});

console.log(`\n${pasaron} pruebas OK`);
