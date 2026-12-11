// Prueba de presupuesto.html con VERSIONES en un navegador real (Chromium), con Firebase SIMULADO y un proyecto de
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

const ITEMS = [
    { type: 'chapter', name: 'STAND' },
    { desc: 'Mostrador', cant: 2, und: 'pza', pu: 500, apu: { mat: [{ d: 'MDF', q: 2, p: 100 }], cs: 0, ind: 10, util: 30 } },
    { desc: 'Apagado', cant: 1, und: 'glb', pu: 1000, activo: false },
    { type: 'chapter', name: 'LETREROS' },
    { id: 'itL', desc: 'Letrero', cant: 1, und: 'pza', pu: 300, prod_resp: 'Pollo' },
];
const DATOS = { clientes: { cliP: { nombre: 'Cliente de prueba' } }, proyectos: { cliP: { proyP: {
    nombre: 'Proyecto de prueba versiones', estado: 'cotizacion', presupuesto: { items: ITEMS },
    licitaciones: { L1: { worker_name: 'Pollo', estado: 'aprobado', tareas: { m_4: { originIdx: 4, monto: 100 } } } },
} } } };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errores = [];
page.on('pageerror', (e) => errores.push(e.message));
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

await page.goto(`${BASE}/presupuesto.html?cid=cliP&pid=proyP`);
try { await page.waitForFunction(() => typeof renderVersionBar === 'function' && document.querySelectorAll('#budget-list [data-id]').length > 0, null, { timeout: 20000 }); }
catch (e) { console.log('errores:', errores.join('\n')); await page.screenshot({ path: join(SALIDA, '0-no-cargo.png') }); throw e; }
await page.waitForTimeout(800);

await paso('migración: el presupuesto viejo pasa a V1 sin cambiar el total', async () => {
    const p = await fb();
    assert.ok(p.presupuesto.versiones && p.presupuesto.versiones.v1, 'versiones/v1 creada: ' + JSON.stringify(ops));
    assert.equal(p.presupuesto.versiones.v1.estado, 'activa');
    const items = Object.values(p.presupuesto.items);
    assert.equal(items.length, 5, 'no se agregan ni se mueven filas');
    assert.equal(items[1].desc, 'Mostrador'); assert.equal(items[4].id, 'itL');
    assert.ok(Object.keys(p.presupuesto.versiones).length === 1);
    const t = await page.evaluate(() => document.getElementById('t-total').textContent);
    assert.match(t.replace(/\s/g, ''), /1[.,]?300/, 'total ' + t);
    assert.ok(existsResp(await page.evaluate(() => window._fbFalso.datos.respaldos_agente)), 'respaldo de la migración');
    await captura('1-migrado-v1');
});
function existsResp(r) { return r && Object.values(r).some((d) => Object.values(d).some((x) => /migraci/.test(x.motivo))); }

await paso('duplicar versión: copia al final, la V1 sigue igual', async () => {
    // el diálogo nuevo (11/12): todo desmarcado por defecto; "Marcar todo" copia toda la versión
    await page.evaluate(() => { duplicarVersion(); });
    await page.waitForSelector('#dv-modal');
    assert.equal(await page.evaluate(() => document.querySelectorAll('#dv-modal .dv-chk:checked').length), 0, 'todos desmarcados por defecto');
    await page.fill('#dv-nombre', 'V2 – Ajuste cliente');
    await page.click('#dv-todo');
    await captura('2a-elegir-items');
    await page.click('#dv-si');
    await page.waitForFunction(() => Object.keys(window._fbFalso.datos.proyectos.cliP.proyP.presupuesto.versiones || {}).length === 2, null, { timeout: 10000 });
    await page.waitForTimeout(800);
    const p = await fb();
    const items = Object.values(p.presupuesto.items);
    assert.equal(items.length, 10);
    assert.equal(items[4].id, 'itL', 'la V1 no se mueve');
    assert.ok(items.slice(5).every((x) => x.version_id === 'v2'));
    assert.equal(items[9].prod_resp, undefined, 'no copia lo de producción');
    await captura('2-duplicada-v2');
});

await paso('ver la V2: solo sus filas; el total del proyecto sigue siendo el de la V1', async () => {
    await page.evaluate(() => verVersion('v2'));
    await page.waitForTimeout(500);
    const vis = await page.evaluate(() => [...document.querySelectorAll('#budget-list [data-id]')].filter((e) => e.offsetParent !== null).length);
    assert.equal(vis, 5, 'filas visibles de la V2');
    const p = await fb();
    assert.equal(p.presupuesto_total, 1300, 'presupuesto_total = versión de trabajo');
    const lbl = await page.evaluate(() => document.getElementById('t-ver-lbl') && document.getElementById('t-ver-lbl').textContent);
    assert.match(lbl || '', /no suma/);
    await captura('3-viendo-v2');
});

await paso('editar en la V2 no toca la V1', async () => {
    await page.evaluate(() => { const i = data.findIndex((x) => x && x.version_id === 'v2' && x.desc === 'Mostrador'); data[i].pu = 400; render(); saveDB(true); });
    await page.waitForTimeout(800);
    const items = Object.values((await fb()).presupuesto.items);
    assert.equal(items[1].pu, 500); assert.equal(items[6].pu, 400);
});

await paso('activar la V2 con la licitación y producción atadas a la V1: avisa la lista, y con OK pasa a sumar y las marca', async () => {
    dialogos.length = 0;
    await page.evaluate(() => activarVersion('v2'));
    await page.waitForFunction(() => (window._fbFalso.datos.proyectos.cliP.proyP.presupuesto.versiones.v2 || {}).estado === 'activa', null, { timeout: 10000 });
    await page.waitForTimeout(600);
    const p = await fb();
    assert.equal(p.presupuesto.versiones.v1.estado, 'borrador');
    assert.equal(p.presupuesto_total, 1100);
    assert.ok(dialogos.some((d) => /Pollo|licitaci/i.test(d)), 'mostró la lista: ' + JSON.stringify(dialogos));
    assert.ok(ops.some(([o, s]) => o === 'activar' && s === 409), 'primero pidió confirmación');
    assert.equal(p.licitaciones.L1.version_id, 'v1', 'la licitación queda con su versión original');
    assert.equal(Object.values(p.presupuesto.items)[4].prod_resp, 'Pollo', 'nada se borra');
    await captura('4-v2-activa');
});

await paso('aprobar la V2 (ya es la de trabajo): archiva la V1, no borra nada', async () => {
    await page.evaluate(() => aprobarVersion('v2'));
    await page.waitForFunction(() => (window._fbFalso.datos.proyectos.cliP.proyP.presupuesto.versiones.v2 || {}).estado === 'aprobada', null, { timeout: 10000 });
    await page.waitForTimeout(600);
    const p = await fb();
    assert.equal(p.presupuesto.versiones.v1.estado, 'archivada');
    assert.equal(p.licitaciones.L1.version_id, 'v1');
    assert.equal(Object.values(p.presupuesto.items).length, 10, 'nada se borra');
    await captura('5-v2-aprobada');
});

await paso('comparar versiones: totales por capítulo', async () => {
    await page.evaluate(() => compararVersiones());
    await page.waitForTimeout(400);
    const txt = await page.evaluate(() => document.getElementById('ver-comp-body').innerText);
    assert.match(txt, /STAND/); assert.match(txt, /LETREROS/);
    await captura('6-comparar');
});

await page.setViewportSize({ width: 412, height: 860 });
await page.evaluate(() => { const m = document.getElementById('mod-ver-comp'); if (m) m.style.display = 'none'; });
await captura('7-celular');

await paso('versión nueva eligiendo 2 ítems (celular): copia solo esos y sus capítulos; sin marcar nada nace vacía', async () => {
    const antes = Object.keys((await fb()).presupuesto.items).length;
    await page.evaluate(() => { duplicarVersion('v2'); });
    await page.waitForSelector('#dv-modal');
    await page.fill('#dv-nombre', 'V3 – Solo dos');
    const ns = await page.evaluate(() => [...document.querySelectorAll('#dv-modal .dv-it')].filter((l) => /Mostrador|Letrero/.test(l.textContent)).map((l) => l.querySelector('input').dataset.n));
    assert.equal(ns.length, 2);
    for (const n of ns) await page.click(`#dv-modal .dv-chk[data-n="${n}"]`);
    assert.match(await page.evaluate(() => document.getElementById('dv-cuenta').textContent), /^2 de /);
    await captura('8-elegir-2-celular');
    await page.click('#dv-si');
    await page.waitForFunction(() => Object.keys(window._fbFalso.datos.proyectos.cliP.proyP.presupuesto.versiones || {}).length === 3, null, { timeout: 10000 });
    await page.waitForTimeout(600);
    const p = await fb();
    const nuevas = Object.values(p.presupuesto.items).filter((x) => x && x.version_id === 'v3');
    assert.deepEqual(nuevas.map((x) => x.type === 'chapter' ? 'cap:' + x.name : x.desc), ['cap:STAND', 'Mostrador', 'cap:LETREROS', 'Letrero']);
    assert.equal(Object.keys(p.presupuesto.items).length, antes + 4, 'se agrega al final, nada se mueve');
    assert.match(await page.evaluate(() => document.getElementById('ver-bar').innerText), /2 ítems/);
    // nombres repetidos en una misma versión: aviso en la barra
    await page.evaluate(() => { const i = data.findIndex((x) => x && x.version_id === 'v3' && x.desc === 'Mostrador'); data.splice(i + 1, 0, Object.assign({}, data[i], { id: 'dupeX' })); render(); });
    assert.match(await page.evaluate(() => document.getElementById('ver-bar').innerText), /repetidos: «Mostrador» \(2 veces\)/);
    await captura('9-aviso-repetidos');
    await page.evaluate(() => { data = data.filter((x) => !(x && x.id === 'dupeX')); render(); });
    // sin marcar nada: versión vacía
    await page.evaluate(() => { duplicarVersion('v3'); });
    await page.waitForSelector('#dv-modal');
    await page.fill('#dv-nombre', 'V4 – Vacía');
    await page.click('#dv-si');
    await page.waitForFunction(() => Object.keys(window._fbFalso.datos.proyectos.cliP.proyP.presupuesto.versiones || {}).length === 4, null, { timeout: 10000 });
    await page.waitForTimeout(400);
    assert.equal(Object.values((await fb()).presupuesto.items).filter((x) => x && x.version_id === 'v4').length, 0);
});

const graves = errores.filter((e) => !/Failed to fetch|NetworkError|logo|favicon|404|ERR_/.test(e));
assert.deepEqual(graves, [], 'errores de la página: ' + graves.join(' | '));
console.log(`\n${n}/${n} pasos OK (ops: ${ops.map((o) => o.join(':')).join(', ')})`);
await browser.close(); srv.close();
