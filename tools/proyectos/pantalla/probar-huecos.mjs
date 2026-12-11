// Prueba de presupuesto.html con HUECOS en la lista de ítems (caso real 11/12: un null rompía la pantalla entera) y
// VERSIONES en un navegador real (Chromium), con Firebase SIMULADO y un proyecto de
// prueba inventado. Las operaciones de /api/proyectos corren con el MISMO código del servidor
// (functions/proyectos) sobre una copia en memoria. No toca la base real ni gasta IA.
// Uso: cd tools/proyectos && node pantalla/probar-pantalla.mjs   → capturas en tools/proyectos/pantalla/salida/
import { createRequire } from 'node:module';
import http from 'node:http';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const P = require('../../../functions/proyectos/index.js');
const { crearAlmacenMemoria } = require('../../agente/almacen-memoria.cjs');

const RAIZ = resolve(new URL('../../..', import.meta.url).pathname);
const PUB = join(RAIZ, 'public');
const SALIDA = resolve(new URL('./salida', import.meta.url).pathname);
mkdirSync(SALIDA, { recursive: true });
const TIPOS = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
const srv = http.createServer((req, res) => {
    const ruta = join(PUB, decodeURIComponent(req.url.split('?')[0]));
    if (!ruta.startsWith(PUB) || !existsSync(ruta) || statSync(ruta).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TIPOS[extname(ruta)] || 'application/octet-stream' });
    res.end(readFileSync(ruta));
}).listen(0);
const BASE = `http://127.0.0.1:${srv.address().port}`;

const AG = (conv) => ({ conv, tipo: 'alternativa', borrador: 'b1' });
const ITEMS = [
    { type: 'chapter', name: 'LETRERO CHIVAS REGAL', agente: AG('c1') },
    { id: 'a1', desc: 'Letrero vertical', cant: 1, und: 'pza', pu: 3784.72, activo: false, agente: AG('c1'), apu: { mat: [{ d: 'Acrilico', q: 1, p: 100, origen: 'base' }], cs: 55, ind: 10, util: 50 } },
    { id: 'a2', desc: 'Letrero horizontal', cant: 1, und: 'pza', pu: 5796.5, activo: false, agente: AG('c1') },
    { id: 'a3', desc: 'Letrero 60x60', cant: 1, und: 'pza', pu: 2913.66, agente: AG('c1') },
];
const DATOS = { clientes: { cliP: { nombre: 'STRATIVA' } }, proyectos: { cliP: { proyP: {
    nombre: 'LETRERO CHIVAS REGAL', estado: 'cotizacion', presupuesto: { items: ITEMS, entrega: '7 días' },
} } } };
{
    const al0 = crearAlmacenMemoria(JSON.parse(JSON.stringify(DATOS)), P.RUTAS);
    const r1 = await P.atender(al0, { accion: 'versiones', cid: 'cliP', pid: 'proyP', op: 'duplicar', nombre: 'Versión 2 – Letrero corpóreo + cantos dorados', conv: 'c2', mapa_ids: { a1: 'b1x', a2: 'b2x', a3: 'b3x' }, idempotencia: 'nueva_version-c2' }, { uid: 'renzo', rol: 'dueño', via: 'mcp' });
    assert.equal(r1.status, 200);
    DATOS.proyectos = al0.datos.proyectos;
    DATOS.proyectos.cliP.proyP.presupuesto.items.splice(3, 0, null);
    DATOS.proyectos.cliP.proyP.presupuesto.items.push(null);
    if (process.env.HUECO) DATOS.proyectos.cliP.proyP.presupuesto.items.splice(3, 0, null);
    if (process.env.HUECOFIN) DATOS.proyectos.cliP.proyP.presupuesto.items.push(null);
}
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const errores = [];
page.on('pageerror', (e) => errores.push(e.message)); page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errores.push('console: ' + m.text()); });
page.on('dialog', async (d) => { dialogos.push(d.message()); if (d.type() === 'prompt') await d.accept(respuestasPrompt.shift() || ''); else await d.accept(); });
const dialogos = [], respuestasPrompt = [];
const FB = readFileSync(join(RAIZ, 'tools/agente/pantalla/firebase-falso.js'), 'utf8') + '\n' + readFileSync(new URL('./firebase-presupuesto.js', import.meta.url), 'utf8');
// (Playwright usa la ÚLTIMA ruta registrada que coincide: primero las generales)
await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript', body: '' }));
await page.route(/gstatic\.com\/firebasejs\/.*firebase-app-compat\.js/, (r) => r.fulfill({ contentType: 'text/javascript', body: FB }));
await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
await page.route(/unpkg\.com|fonts\.googleapis|fonts\.gstatic/, (r) => r.fulfill({ body: '' }));
// las librerías de cdnjs no se bajan en la prueba: Sortable y pdf.js mínimos (no se usan en estos pasos)
const STUBS = { Sortable: 'window.Sortable={create:function(){return{destroy:function(){},option:function(){}}}};', 'pdf.js': 'window.pdfjsLib={GlobalWorkerOptions:{}};' };
await page.route(/cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net/, (r) => { const u = r.request().url(); const k = Object.keys(STUBS).find((x) => u.includes('/' + x + '/')); return r.fulfill({ contentType: 'text/javascript', body: k ? STUBS[k] : '' }); });
// /api/proyectos: el código real del servidor sobre la base simulada de la página
const ops = [];
await page.route('**/api/proyectos', async (r) => {
    const b = JSON.parse(r.request().postData() || '{}');
    const datos = await page.evaluate(() => JSON.parse(JSON.stringify(window._fbFalso.datos)));
    const al = crearAlmacenMemoria(datos, P.RUTAS);
    const res = await P.atender(al, b, { uid: 'renzo', rol: 'dueño', via: 'prueba' });
    ops.push([b.op, res.status]);
    await page.evaluate((d) => { Object.keys(d).forEach((k) => window._fbFalso.set(k, d[k])); }, al.datos);
    await r.fulfill({ status: res.status, contentType: 'application/json', body: JSON.stringify(res.cuerpo) });
});
await page.addInitScript((d) => { window.__datosPrueba = d; }, DATOS);
await page.addInitScript(() => {
    // carga los datos inventados apenas exista el Firebase falso
    const t = setInterval(() => { if (window._fbFalso && !window.__cargado) { window.__cargado = true; Object.keys(window.__datosPrueba).forEach((k) => window._fbFalso.set(k, window.__datosPrueba[k])); clearInterval(t); } }, 1);
});

const fb = () => page.evaluate(() => JSON.parse(JSON.stringify(window._fbFalso.datos.proyectos.cliP.proyP)));
const captura = async (n) => { await page.waitForTimeout(300); await page.screenshot({ path: join(SALIDA, n + '.png'), fullPage: false }); console.log('captura', n); };
let n = 0;
const paso = async (nombre, fn) => { n++; await fn(); console.log('ok  ', nombre); };

// copia guardada en el celular (caso real 11/12: la copia se mostraba antes de tiempo y la pantalla quedaba en blanco)
await page.addInitScript((d) => localStorage.setItem('rubik_pres_cliP_proyP', JSON.stringify(d)), DATOS.proyectos.cliP.proyP.presupuesto);
if (process.env.VISTA) await page.addInitScript((v) => localStorage.setItem('rubik_pres_vista_cliP_proyP', v), process.env.VISTA);
await page.goto(`${BASE}/presupuesto.html?cid=cliP&pid=proyP`);
try { await page.waitForFunction(() => typeof renderVersionBar === 'function' && document.querySelectorAll('#budget-list [data-id]').length > 0, null, { timeout: 20000 }); }
catch (e) { console.log('errores:', errores.join('\n')); await page.screenshot({ path: join(SALIDA, '0-no-cargo.png') }); throw e; }
console.log('errores:', errores);
assert.deepEqual(errores, [], 'sin errores');
assert.equal(await page.evaluate(() => [...document.querySelectorAll('#budget-list [data-id]')].filter(e => e.style.display !== 'none').length), 4, 'V1: capítulo y sus 3 ítems');
await page.evaluate(() => saveDB(true)); await page.waitForTimeout(500);
assert.deepEqual((await page.evaluate(() => window._fbFalso.datos.proyectos.cliP.proyP.presupuesto.items)).map(x => x && (x.id || x.type)), ['chapter', 'a1', 'a2', null, 'a3', 'chapter', 'b1x', 'b2x', 'b3x', null], 'al guardar nada se corre ni se borra');
console.log('ok   presupuesto con huecos: se ve y al guardar no se mueve nada');
await captura('huecos');
await browser.close(); srv.close();
