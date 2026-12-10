// Pruebas de las VERSIONES del presupuesto (functions/proyectos/versiones.js + public/js/versiones.js) con la base EN
// MEMORIA: un proyecto de prueba inventado. Uso: cd tools/proyectos && node probar-versiones.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const VER = require('../../functions/proyectos/versiones.js');
const P = require('../../functions/proyectos/index.js');
const V = require('../../public/js/versiones.js');
const { crearAlmacenMemoria } = require('../agente/almacen-memoria.cjs');

const ITEMS = () => [
    { type: 'chapter', name: 'STAND' },
    { desc: 'Mostrador', cant: 2, pu: 500, apu: { mat: [{ d: 'MDF', q: 2, p: 100 }] }, img: 'https://x/foto.jpg', prod_resp: 'Pollo' },
    { desc: 'Apagado', cant: 1, pu: 1000, activo: false },
    { type: 'chapter', name: 'LETREROS' },
    { id: 'itL', desc: 'Letrero', cant: 1, pu: 300 },
];
const datos = () => ({ proyectos: { cliA: { proyA: {
    nombre: 'Proyecto de prueba', presupuesto: { impuestos: true, descuento_pct: 10, items: ITEMS() },
    licitaciones: { L1: { worker_name: 'Pollo', estado: 'aprobado', tareas: { m_1: { originIdx: 1, monto: 100 } } } },
} } } });
const quien = { uid: 'u1', rol: 'dueño', via: 'prueba' };
let n = 0, ok = 0;
async function prueba(nombre, fn) { n++; try { await fn(); ok++; console.log('ok  ', nombre); } catch (e) { console.log('FALLA', nombre, '\n', e); process.exitCode = 1; } }
const op = (al, b) => P.atender(al, Object.assign({ accion: 'versiones', cid: 'cliA', pid: 'proyA' }, b), quien);
const pres = (al) => al.leer('proyectos/cliA/proyA/presupuesto');

await prueba('sin versiones: V1 virtual activa, mismo total que hoy (el ojo sigue)', async () => {
    const t = V.enTrabajo({ items: ITEMS() });
    assert.equal(t.vid, 'v1'); assert.equal(t.filas.length, 5);
    assert.equal(V.total(ITEMS(), 'v1'), 1300);
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    const r = await op(al, { op: 'ver' });
    assert.equal(r.status, 200); assert.equal(r.cuerpo.de_trabajo, 'v1'); assert.equal(r.cuerpo.sin_versiones, true);
    assert.equal(r.cuerpo.versiones[0].total, 1300);
});

await prueba('migrar: crea V1 activa con respaldo, sin tocar ítems; repetir no hace nada', async () => {
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    const antes = JSON.stringify((await pres(al)).items);
    const r = await op(al, { op: 'migrar' });
    assert.equal(r.status, 200, JSON.stringify(r.cuerpo));
    const p = await pres(al);
    assert.equal(p.versiones.v1.estado, 'activa'); assert.equal(p.versiones.v1.nombre, 'V1 – Original');
    assert.equal(JSON.stringify(p.items), antes, 'ítems intactos');
    assert.match(r.cuerpo.respaldo, /^respaldos_agente\/\d{4}-\d{2}-\d{2}\//);
    const r2 = await op(al, { op: 'migrar' });
    assert.ok(r2.cuerpo.sin_cambios || r2.cuerpo.repetida);
});

await prueba('duplicar: copia al FINAL con ids nuevos y version_id, sin mover lo existente; los totales de V1 no cambian', async () => {
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    const r = await op(al, { op: 'duplicar', nombre: 'V2 – Ajuste cliente', idempotencia: 'dup-000001' });
    assert.equal(r.status, 200, JSON.stringify(r.cuerpo));
    assert.equal(r.cuerpo.version_id, 'v2'); assert.equal(r.cuerpo.copiadas, 5);
    const p = await pres(al), items = V.comoLista(p.items);
    assert.equal(items.length, 10);
    assert.deepEqual(items.slice(0, 5), ITEMS(), 'las posiciones de la V1 no cambian');
    assert.equal(items[5].version_id, 'v2'); assert.equal(items[5].type, 'chapter');
    assert.equal(items[6].img, 'https://x/foto.jpg', 'imágenes'); assert.deepEqual(items[6].apu, ITEMS()[1].apu, 'APU');
    assert.equal(items[6].prod_resp, undefined, 'lo de producción no se copia');
    assert.ok(items[9].id && items[9].id !== 'itL', 'id nuevo');
    assert.equal(p.versiones.v2.estado, 'borrador');
    assert.equal(V.total(items, 'v1'), 1300); assert.equal(V.total(items, 'v2'), 1300);
    assert.equal(V.deTrabajo(p.versiones, items), 'v1', 'la copia no suma hasta activarla');
    assert.equal(V.filas(items, 'v2').length, 5);
});

await prueba('activar: una sola que suma; presupuesto_total con descuento e impuestos de la versión activa', async () => {
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    await op(al, { op: 'duplicar', nombre: 'V2', idempotencia: 'dup-000002' });
    const items = V.comoLista((await pres(al)).items);
    await al.escribir('proyectos/cliA/proyA/presupuesto/items/9/pu', 900);   // la V2 cambia un precio
    // la licitación y la producción están sobre la V1 (la de trabajo): activar otra primero pide confirmación
    const r0 = await op(al, { op: 'activar', version_id: 'v2', idempotencia: 'act-000001' });
    assert.equal(r0.status, 409); assert.equal(r0.cuerpo.requiere_confirmacion, true);
    assert.equal((await pres(al)).versiones.v1.estado, 'activa', 'nada cambió');
    const r = await op(al, { op: 'activar', version_id: 'v2', confirmado: true, idempotencia: 'act-000002' });
    assert.equal(r.status, 200, JSON.stringify(r.cuerpo));
    assert.equal((await al.leer('proyectos/cliA/proyA/licitaciones/L1/version_id')), 'v1');
    const p = await pres(al);
    assert.equal(p.versiones.v2.estado, 'activa'); assert.equal(p.versiones.v1.estado, 'borrador');
    assert.equal(r.cuerpo.de_trabajo, 'v2');
    const sub = 1900; const base = sub - sub * 0.1;
    assert.equal(Math.round((await al.leer('proyectos/cliA/proyA/presupuesto_total')) * 100) / 100, Math.round(base * 1.16 * 100) / 100);
    assert.equal(items.length, 10);
});

await prueba('aprobar: con una licitación sobre la versión de trabajo, primero avisa y no cambia nada; confirmado → aprobada, demás archivadas, la licitación marcada con su versión', async () => {
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    await op(al, { op: 'duplicar', nombre: 'V2 – Aprobada', idempotencia: 'dup-000003' });
    const r = await op(al, { op: 'aprobar', version_id: 'v2', idempotencia: 'apr-000001' });
    assert.equal(r.status, 409); assert.equal(r.cuerpo.requiere_confirmacion, true);
    assert.deepEqual(r.cuerpo.ataduras.map((a) => a.tipo).sort(), ['licitación', 'producción']);
    assert.equal((await pres(al)).versiones.v2.estado, 'borrador', 'sin confirmar no cambia');
    const r2 = await op(al, { op: 'aprobar', version_id: 'v2', confirmado: true, idempotencia: 'apr-000002' });
    assert.equal(r2.status, 200, JSON.stringify(r2.cuerpo));
    const p = await pres(al);
    assert.equal(p.versiones.v2.estado, 'aprobada'); assert.equal(p.versiones.v1.estado, 'archivada');
    const l = await al.leer('proyectos/cliA/proyA/licitaciones/L1');
    assert.equal(l.version_id, 'v1'); assert.equal(l.version_nombre, 'V1 – Original');
    assert.equal(l.tareas.m_1.originIdx, 1, 'no se reasigna');
    assert.equal(V.deTrabajo(p.versiones, p.items), 'v2');
    // con aprobada no se puede "activar" otra: hay que aprobarla
    const r3 = await op(al, { op: 'activar', version_id: 'v1', idempotencia: 'act-000002' });
    assert.equal(r3.status, 409); assert.match(r3.cuerpo.error, /aprobada/);
    // la que suma no se archiva
    const r4 = await op(al, { op: 'archivar', version_id: 'v2', idempotencia: 'arc-000001' });
    assert.equal(r4.status, 400);
});

await prueba('renombrar, archivar y desarchivar (nunca se borra)', async () => {
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    await op(al, { op: 'duplicar', nombre: 'V2', idempotencia: 'dup-000004' });
    assert.equal((await op(al, { op: 'renombrar', version_id: 'v2', nombre: 'V2 – Económica', nota: 'sin letreros', idempotencia: 'ren-000001' })).status, 200);
    assert.equal((await op(al, { op: 'archivar', version_id: 'v2', idempotencia: 'arc-000002' })).status, 200);
    let p = await pres(al);
    assert.equal(p.versiones.v2.estado, 'archivada'); assert.equal(p.versiones.v2.nombre, 'V2 – Económica'); assert.equal(p.versiones.v2.nota, 'sin letreros');
    assert.equal(V.comoLista(p.items).length, 10, 'archivar no borra');
    await op(al, { op: 'desarchivar', version_id: 'v2', idempotencia: 'des-000001' });
    p = await pres(al);
    assert.equal(p.versiones.v2.estado, 'borrador');
    const h = await al.leer('proyectos/cliA/proyA/historial_operaciones');
    assert.ok(Object.values(h).some((x) => x.op === 'versiones_renombrar'));
});

await prueba('módulo compartido: vids por capítulo, etiqueta/encabezado/archivo, capítulos y filtro con índice real', async () => {
    const items = ITEMS().concat(V.duplicarFilas(ITEMS(), 'v1', 'v2', (() => { let k = 0; return () => 'n' + (++k); })()));
    const vs = { v1: { nombre: 'V1 – Original', estado: 'archivada' }, v2: { nombre: 'V2 – Aprobada', estado: 'aprobada', fecha: '2026-12-10' } };
    const f = V.filtroTrabajo({ items, versiones: vs });
    assert.deepEqual(items.map((_, i) => f(i)), [false, false, false, false, false, true, true, true, true, true]);
    assert.deepEqual(V.capitulos(items, 'v2').map((c) => [c.n, c.nombre, c.total]), [[5, 'STAND', 1000], [8, 'LETREROS', 300]]);
    assert.equal(V.encabezado(V.buscar(vs, 'v2')), 'Versión: V2 – Aprobada · 2026-12-10');
    assert.equal(V.paraArchivo(V.buscar(vs, 'v2')), 'V2 Aprobada');
    assert.equal(V.etiqueta({ nombre: 'V3', estado: 'aprobada' }), 'V3 (aprobada)');
    // objeto de Firebase con huecos: no se reindexa
    assert.deepEqual(V.vids({ 0: { type: 'chapter', version_id: 'v2' }, 2: { desc: 'x' } }), ['v2', null, 'v2']);
});

await prueba('crear (vacía) y duplicar con mapa_ids (nueva_version del conector): ids del borrador y su conversación', async () => {
    const al = crearAlmacenMemoria(datos(), P.RUTAS);
    const c = await op(al, { op: 'crear', nombre: 'V2 – De cero', idempotencia: 'crear-000001' });
    assert.equal(c.status, 200, JSON.stringify(c.cuerpo)); assert.equal(c.cuerpo.copiadas, 0);
    let p = await pres(al);
    assert.equal(p.versiones.v2.estado, 'borrador'); assert.equal(p.versiones.v1.estado, 'activa');
    assert.equal(V.comoLista(p.items).length, 5, 'no agrega filas');
    const d = await op(al, { op: 'duplicar', nombre: 'V3', conv: 'convNueva', mapa_ids: { itL: 'nuevoL' }, idempotencia: 'dup-000002' });
    assert.equal(d.status, 200, JSON.stringify(d.cuerpo));
    p = await pres(al);
    const l = V.comoLista(p.items).find((x) => x.id === 'nuevoL');
    assert.ok(l, 'usa el id del mapa'); assert.equal(l.version_id, 'v3');
    assert.equal(V.comoLista(p.items).find((x) => x.id === 'itL').version_id, undefined, 'la original intacta');
    assert.equal(p.versiones.v3.conv, 'convNueva');
});

console.log(`\n${ok}/${n} pruebas OK`);
