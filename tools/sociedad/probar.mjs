// Pruebas de la Sociedad Rubik × Strativa (functions/sociedad): base EN MEMORIA, datos inventados (el repo es público).
// Uso: cd functions && npm install; cd ../tools/sociedad && npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../../functions/sociedad/api.js');
const ESP = require('../../functions/sociedad/espacio.js');
const REQ = require('../../functions/requerimientos/api.js');
const { crearAlmacenMemoria } = require('../agente/almacen-memoria.cjs');

const STR = S.STRATIVA;
const datos = () => ({
    acceso: { hub: { renzo: true }, sociedad: { leo: true } },
    clientes: { [STR]: { nombre: 'STRATIVA', rubro: 'agencia' }, cliTaller: { nombre: 'Cliente del taller' } },
    proyectos: {
        [STR]: { p1: { nombre: 'Stand demo', estado: 'cotizacion', fecha_creacion: '2026-11-10', presupuesto: { items: [{ desc: 'Counter', cant: 1, pu: 1000 }] },
            agente: { conversaciones_meta: { c1: { titulo: 'v1' }, c2: { titulo: 'v2' } } } }, p2: { nombre: 'Letrero demo', estado: 'produccion' } },
        cliTaller: { t1: { nombre: 'Obra del taller', estado: 'produccion' } },
    },
    requerimientos: { r1: { estado: 'pendiente', titulo: 'Pedido Strativa', cliente: { cid: STR, nombre: 'STRATIVA' } }, r2: { estado: 'pendiente', titulo: 'Otro', cliente: { cid: 'cliTaller', nombre: 'Cliente del taller' } } },
});
const authFalso = (usuarios = {}) => ({
    getUser: async (uid) => ({ uid, email: usuarios[uid] || null }),
    getUserByEmail: async (email) => { const uid = Object.keys(usuarios).find((k) => usuarios[k] === email); if (!uid) throw Object.assign(new Error('no'), { code: 'auth/user-not-found' }); return { uid, email }; },
    createUser: async ({ email }) => { const uid = 'nuevo' + Object.keys(usuarios).length; usuarios[uid] = email; return { uid, email }; },
});
let bien = 0, total = 0;
async function prueba(n, fn) { total++; try { await fn(); bien++; console.log('ok  ', n); } catch (e) { console.log('FALLA', n, '\n', e); process.exitCode = 1; } }

await prueba('campo espacio: sin campo = rubik; el proyecto hereda del cliente', async () => {
    assert.equal(ESP.espacioDe(null), 'rubik');
    assert.equal(ESP.espacioDe({}, { espacio: 'sociedad' }), 'sociedad');
    assert.equal(ESP.espacioDe({ espacio: 'rubik' }, { espacio: 'sociedad' }), 'rubik');
    assert.equal(ESP.espacioDe({ espacio: 'otra' }), 'rubik');
});

await prueba('accesos: el dueño ve todo y administra; el socio solo ve la sociedad; el resto, nada', async () => {
    const al = crearAlmacenMemoria(datos(), S.RUTAS, S.ARCHIVOS);
    const dep = { auth: authFalso() };
    assert.equal((await S.atender(al, { accion: 'quien' }, { uid: 'renzo' }, dep)).cuerpo.rol, 'dueño');
    assert.equal((await S.atender(al, { accion: 'quien' }, { uid: 'leo' }, dep)).cuerpo.rol, 'socio');
    assert.equal((await S.atender(al, { accion: 'resumen' }, { uid: 'intruso' }, dep)).status, 403);
    assert.equal((await S.atender(al, { accion: 'migrar_strativa' }, { uid: 'leo' }, dep)).status, 403, 'el socio no migra');
    assert.equal((await S.atender(al, { accion: 'agregar_socio', email: 'x@y.com' }, { uid: 'leo' }, dep)).status, 403);
    const r = (await S.atender(al, { accion: 'resumen' }, { uid: 'leo' }, dep)).cuerpo;
    assert.equal(r.clientes.length, 0, 'antes de migrar no hay nada en la sociedad'); assert.equal(r.strativa_migrada, false);
});

await prueba('migrar STRATIVA: respaldo, espacio en cliente, proyectos, cotizaciones y requerimientos; sin borrar ni tocar lo del taller', async () => {
    const al = crearAlmacenMemoria(datos(), S.RUTAS, S.ARCHIVOS);
    const dep = { auth: authFalso() };
    const antes = JSON.parse(JSON.stringify(al.datos.proyectos));
    const m = await S.atender(al, { accion: 'migrar_strativa' }, { uid: 'renzo', nombre: 'Renzo' }, dep);
    assert.equal(m.status, 200, JSON.stringify(m.cuerpo));
    assert.deepEqual([m.cuerpo.proyectos, m.cuerpo.cotizaciones, m.cuerpo.requerimientos], [2, 2, 1]);
    assert.ok(al.archivos.has(m.cuerpo.respaldo), 'respaldo en Storage');
    const resp = JSON.parse(Buffer.from(al.archivos.get(m.cuerpo.respaldo).buf).toString());
    assert.deepEqual(resp.proyectos, antes[STR], 'el respaldo tiene todo lo de antes');
    const D = al.datos;
    assert.equal(D.clientes[STR].espacio, 'sociedad'); assert.equal(D.clientes[STR].es_socio, true); assert.equal(D.clientes[STR].nombre, 'STRATIVA');
    assert.equal(D.proyectos[STR].p1.espacio, 'sociedad'); assert.equal(D.proyectos[STR].p1.presupuesto.items[0].desc, 'Counter', 'no se pierde nada');
    assert.equal(D.proyectos[STR].p1.agente.conversaciones_meta.c2.espacio, 'sociedad');
    assert.equal(D.requerimientos.r1.espacio, 'sociedad'); assert.equal(D.requerimientos.r2.espacio, undefined, 'lo del taller no se toca');
    assert.equal(D.proyectos.cliTaller.t1.espacio, undefined);
    const r = (await S.atender(al, { accion: 'resumen' }, { uid: 'leo' }, dep)).cuerpo;
    assert.deepEqual(r.clientes.map((c) => c.nombre), ['STRATIVA']); assert.equal(r.proyectos.length, 2); assert.equal(r.proyectos.find((p) => p.pid === 'p1').total, 1000);
    assert.deepEqual(r.requerimientos.map((x) => x.id), ['r1']); assert.equal(r.strativa_migrada, true);
    // idempotente
    assert.equal((await S.atender(al, { accion: 'migrar_strativa' }, { uid: 'renzo' }, dep)).status, 200);
    // y se puede volver atrás
    await S.atender(al, { accion: 'mover_cliente', cid: STR, espacio: 'rubik' }, { uid: 'renzo' }, dep);
    assert.equal(D.proyectos[STR].p2.espacio, 'rubik');
    assert.equal((await S.atender(al, { accion: 'mover_cliente', cid: STR, espacio: 'otra' }, { uid: 'renzo' }, dep)).status, 400);
});

await prueba('socios: dar acceso por correo (cuenta existente o nueva), listar y quitar', async () => {
    const al = crearAlmacenMemoria(datos(), S.RUTAS, S.ARCHIVOS);
    const usuarios = { sergio1: 'sergio@agencia.demo', renzo: 'dueno@demo.bo' };
    const dep = { auth: authFalso(usuarios) };
    const a = (await S.atender(al, { accion: 'agregar_socio', email: 'Sergio@agencia.demo' }, { uid: 'renzo' }, dep)).cuerpo;
    assert.equal(a.uid, 'sergio1'); assert.equal(a.cuenta_nueva, false); assert.equal(al.datos.acceso.sociedad.sergio1, true);
    const b = (await S.atender(al, { accion: 'agregar_socio', email: 'leonardo@agencia.demo' }, { uid: 'renzo' }, dep)).cuerpo;
    assert.equal(b.cuenta_nueva, true); assert.match(b.siguiente, /Olvidaste/);
    assert.equal((await S.atender(al, { accion: 'agregar_socio', email: 'dueno@demo.bo' }, { uid: 'renzo' }, dep)).status, 409, 'el dueño no se vuelve socio');
    assert.equal((await S.atender(al, { accion: 'agregar_socio', email: 'malo' }, { uid: 'renzo' }, dep)).status, 400);
    const l = (await S.atender(al, { accion: 'socios' }, { uid: 'renzo' }, dep)).cuerpo.socios.map((s) => s.uid).sort();
    assert.ok(l.includes('sergio1') && l.includes('leo'));
    await S.atender(al, { accion: 'quitar_socio', uid: 'sergio1' }, { uid: 'renzo' }, dep);
    assert.equal((await S.atender(al, { accion: 'quien' }, { uid: 'sergio1' }, dep)).status, 403);
});

await prueba('requerimientos: el espacio viene del cliente o se da (Kay: pedidos de Leonardo o Sergio)', async () => {
    const d = datos(); d.clientes[STR].espacio = 'sociedad';
    const al = crearAlmacenMemoria(d, REQ.RUTAS, REQ.ARCHIVOS);
    const a = await REQ.atender(al, { accion: 'crear', cliente: { cid: STR }, descripcion: 'stand' }, 'renzo');
    assert.equal(a.cuerpo.espacio, 'sociedad'); assert.equal(al.datos.requerimientos[a.cuerpo.id].espacio, 'sociedad');
    const b = await REQ.atender(al, { accion: 'crear', cliente: { nombre: 'Yanbal' }, espacio: 'sociedad', descripcion: 'counter', origen: { canal: 'whatsapp', ref: 'm1', remitente: 'Leonardo' } }, 'renzo');
    assert.equal(al.datos.requerimientos[b.cuerpo.id].espacio, 'sociedad');
    const c = await REQ.atender(al, { accion: 'crear', cliente: { cid: 'cliTaller' }, descripcion: 'x' }, 'renzo');
    assert.equal(c.cuerpo.espacio, 'rubik');
    assert.equal((await REQ.atender(al, { accion: 'crear', espacio: 'otra' }, 'renzo')).status, 400);
    await REQ.atender(al, { accion: 'editar', id: c.cuerpo.id, cliente: { cid: STR } }, 'renzo');
    assert.equal(al.datos.requerimientos[c.cuerpo.id].espacio, 'sociedad', 'al cambiar de cliente toma su espacio');
});

console.log(`\n${bien}/${total} pruebas OK`);
