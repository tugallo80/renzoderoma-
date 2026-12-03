// Pruebas de functions/whatsapp/historial.js. Base FALSA en memoria que, como Realtime Database, rechaza cualquier
// valor undefined. Sin IA, sin red, sin costo. Uso: cd tools/whatsapp && npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('../../functions/whatsapp/historial.js');
const { buildPrompt } = require('../../functions/whatsapp/prompt.js');

function tieneUndefined(v, ruta = '') {
    if (v === undefined) return ruta || '(raíz)';
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { const r = tieneUndefined(x, `${ruta}.${k}`); if (r) return r; }
    return null;
}
function baseFalsa() {
    const escrito = { push: [], update: [] };
    const db = {
        ref: (ruta) => ({
            // lectura como Realtime Database: limitToLast(undefined) TIRA (era el bug); devuelve los últimos n por ts
            orderByChild: () => ({ limitToLast: (n) => {
                if (!Number.isInteger(n) || n < 1) throw new Error('Query.limitToLast: First argument must be a positive integer.');
                return { get: async () => {
                    const items = escrito.push.filter((p) => p.ruta === ruta).map((p) => p.v).sort((a, b) => a.ts - b.ts).slice(-n);
                    return { exists: () => items.length > 0, forEach: (cb) => items.forEach((v) => cb({ val: () => v })) };
                } };
            } }),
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

await prueba('leerHistorial: sin n usa 10, devuelve SIEMPRE una lista y nunca tira', async () => {
    const { db } = baseFalsa();
    assert.deepEqual(await H.leerHistorial(db, '59100000000'), [], 'sin mensajes: lista vacía');
    for (let i = 0; i < 8; i++) await H.guardarHistorial(db, '59171111111', 'pregunta ' + i, 'respuesta ' + i, 'Ana', 'CLIENTE');
    const h = await H.leerHistorial(db, '59171111111');
    assert.ok(Array.isArray(h)); assert.equal(h.length, H.N_HISTORIAL);
    assert.deepEqual(h[h.length - 1], { role: 'model', content: 'respuesta 7' });
    assert.equal((await H.leerHistorial(db, '59171111111', 3)).length, 3);
    const rota = { ref: () => ({ orderByChild: () => { throw new Error('sin red'); } }) };
    assert.deepEqual(await H.leerHistorial(rota, 'x'), [], 'error de la base: lista vacía');
});

await prueba('el flujo del webhook: número sin nombre en /personal ni /clientes, y el admin, sin errores en guardar ni en buildPrompt', async () => {
    const { db } = baseFalsa();
    // número desconocido: identificarRol no le da nombre; el handler usa el número (quien.nombre || from)
    for (const [from, quien] of [['59179999999', { rol: 'DESCONOCIDO' }], ['59176868833', { rol: 'ADMIN', nombre: 'Renzo' }]]) {
        for (let vuelta = 0; vuelta < 2; vuelta++) {
            const nombre = quien.nombre || from;
            const historial = await H.leerHistorial(db, from);            // como en index.js: sin n
            const prompt = buildPrompt(quien.rol, nombre, quien.rol === 'ADMIN' ? '\nPROYECTOS: demo' : '', historial, 'hola ' + vuelta);
            assert.ok(prompt.includes('Mensaje actual del usuario: hola ' + vuelta));
            if (vuelta === 1) assert.ok(prompt.includes('HISTORIAL RECIENTE:\nUsuario: hola 0\nAsistente: respuesta'), 'la segunda vez usa la conversación previa');
            await H.guardarHistorial(db, from, 'hola ' + vuelta, 'respuesta ' + vuelta, nombre, quien.rol);
        }
    }
    // también con nombre y rol undefined (como fallaba el 01/12)
    await H.guardarHistorial(db, '59170000009', 'x', 'y', undefined, undefined);
    assert.ok(buildPrompt(undefined, undefined, '', undefined, 'x').includes('Visitante'), 'buildPrompt aguanta historial undefined');
    assert.ok(!buildPrompt('ADMIN', 'Renzo', '', 'texto viejo', 'x').includes('HISTORIAL'), 'y un historial que no es lista');
});

console.log(`\n${pasaron} pruebas OK`);
