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
    assert.equal((await S.atender(al, { accion: 'mover_cliente', cid: STR, espacio: 'sociedad' }, { uid: 'leo' }, dep)).status, 403, 'el socio no mueve clientes');
    assert.equal((await S.atender(al, { accion: 'agregar_socio', email: 'x@y.com' }, { uid: 'leo' }, dep)).status, 403);
    const r = (await S.atender(al, { accion: 'resumen' }, { uid: 'leo' }, dep)).cuerpo;
    assert.equal(r.clientes.length, 0, 'el módulo empieza vacío'); assert.equal(r.strativa_en_sociedad, false);
});

await prueba('módulo vacío: STRATIVA sigue en Rubik; dueño y socio crean clientes y proyectos en la sociedad', async () => {
    const al = crearAlmacenMemoria(datos(), S.RUTAS, S.ARCHIVOS);
    const dep = { auth: authFalso(), finanzas: async () => { throw new Error('sin finanzas'); } };
    const r0 = (await S.atender(al, { accion: 'resumen' }, { uid: 'leo' }, dep)).cuerpo;
    assert.equal(r0.clientes.length, 0, 'empieza vacío'); assert.equal(r0.strativa_en_sociedad, false);
    assert.equal((await S.atender(al, { accion: 'migrar_strativa' }, { uid: 'renzo' }, dep)).status, 400, 'ya no hay migración');
    const c = (await S.atender(al, { accion: 'crear_cliente', nombre: 'Yanbal', rubro: 'Cosmética' }, { uid: 'leo', nombre: 'Leonardo' }, dep)).cuerpo;
    assert.equal(c.creado, true); assert.equal(al.datos.clientes[c.cid].espacio, 'sociedad');
    assert.equal((await S.atender(al, { accion: 'crear_cliente', nombre: 'yanbal' }, { uid: 'renzo' }, dep)).cuerpo.creado, false, 'no duplica');
    const p = (await S.atender(al, { accion: 'crear_proyecto', cid: c.cid, nombre: 'Counter' }, { uid: 'leo' }, dep)).cuerpo;
    assert.equal(al.datos.proyectos[c.cid][p.pid].espacio, 'sociedad');
    assert.equal((await S.atender(al, { accion: 'crear_proyecto', cid: STR, nombre: 'X' }, { uid: 'leo' }, dep)).status, 403, 'no en un cliente de Rubik');
    assert.equal(al.datos.clientes[STR].espacio, undefined, 'STRATIVA no se toca');
    const r = (await S.atender(al, { accion: 'resumen' }, { uid: 'leo' }, dep)).cuerpo;
    assert.deepEqual(r.clientes.map((x) => x.nombre), ['Yanbal']); assert.equal(r.proyectos.length, 1);
    // si quedó en la sociedad por la versión anterior, el dueño la devuelve (con respaldo)
    al.datos.clientes[STR].espacio = 'sociedad';
    const m = (await S.atender(al, { accion: 'mover_cliente', cid: STR, espacio: 'rubik' }, { uid: 'renzo' }, dep)).cuerpo;
    assert.equal(al.datos.clientes[STR].espacio, 'rubik'); assert.ok(al.archivos.has(m.respaldo));
    assert.equal((await S.atender(al, { accion: 'mover_cliente', cid: STR, espacio: 'sociedad' }, { uid: 'leo' }, dep)).status, 403);
});

await prueba('resultados propios del módulo y propuestas de precio: solo el dueño las aprueba', async () => {
    const d = datos(); d.clientes.cY = { nombre: 'Yanbal', espacio: 'sociedad' }; d.proyectos.cY = { p: { nombre: 'Counter', espacio: 'sociedad' } };
    d.base_datos = { materiales: { MDF: { n: 'MDF', p: 250, u: 'pl' } } };
    d.base_propuestas = { k1: { estado: 'pendiente', material_clave: 'MDF', material: 'MDF', precio_actual: 250, precio_nuevo: 270, unidad: 'pl', proveedor: 'Maderas', compra_id: 'c1' },
        k2: { estado: 'pendiente', material_clave: 'ACRILICO_3MM', material: 'Acrílico 3 mm', precio_actual: null, precio_nuevo: 180, unidad: 'pl', nuevo: true } };
    const al = crearAlmacenMemoria(d, S.RUTAS, S.ARCHIVOS);
    const dep = { auth: authFalso(), finanzas: async () => ({ venta: { final: 5000 }, cobrado: { pagos_proyecto: 2000 }, gasto: { esperado: 3000, con_pagado: 1000 }, utilidad_esperada: 2000, utilidad_con_pagado: 4000 }) };
    const r = (await S.atender(al, { accion: 'resultados' }, { uid: 'leo' }, dep)).cuerpo;
    assert.deepEqual(r.total, { venta: 5000, cobrado: 2000, costo_contratado: 3000, costo_pagado: 1000, utilidad_esperada: 2000, utilidad_con_pagado: 4000 });
    assert.equal((await S.atender(al, { accion: 'propuestas' }, { uid: 'leo' }, dep)).cuerpo.propuestas.length, 2);
    assert.equal((await S.atender(al, { accion: 'aprobar_propuesta', id: 'k1' }, { uid: 'leo' }, dep)).status, 403, 'el socio no aprueba');
    assert.equal(al.datos.base_datos.materiales.MDF.p, 250);
    assert.equal((await S.atender(al, { accion: 'aprobar_propuesta', id: 'k1' }, { uid: 'renzo', nombre: 'Renzo' }, dep)).status, 200);
    assert.equal(al.datos.base_datos.materiales.MDF.p, 270); assert.equal(al.datos.base_propuestas.k1.estado, 'aprobada');
    assert.equal(Object.values(al.datos.base_datos.historial_cambios).length, 1);
    await S.atender(al, { accion: 'rechazar_propuesta', id: 'k2', motivo: 'precio raro' }, { uid: 'renzo' }, dep);
    assert.equal(al.datos.base_datos.materiales.ACRILICO_3MM, undefined, 'rechazada: la base no cambia');
    assert.equal((await S.atender(al, { accion: 'propuestas' }, { uid: 'renzo' }, dep)).cuerpo.propuestas.length, 0);
});

await prueba('APIs del taller: el socio solo entra con acciones del módulo y en clientes de la sociedad', async () => {
    const A = require('../../functions/sociedad/acceso.js');
    const espacios = { cY: 'sociedad', c1: 'rubik' };
    const ctx = { espacioCliente: async (cid) => espacios[cid] || null, leer: async (r) => (r === 'requerimientos/rS/espacio' ? 'sociedad' : 'rubik') };
    const ok = (area, b) => A.permitidoSocio(A.REGLAS[area], b, ctx);
    assert.equal(await ok('agente', { accion: 'enviar', cid: 'cY' }), true);
    assert.notEqual(await ok('agente', { accion: 'enviar', cid: 'c1' }), true);
    assert.equal(await ok('compras', { accion: 'registrar', cid: 'cY' }), true);
    assert.notEqual(await ok('compras', { accion: 'balance_mensual' }), true, 'la contabilidad de Rubik, no');
    assert.notEqual(await ok('compras', { accion: 'registrar', categoria: 'alquiler' }), true);
    assert.equal(await ok('licitaciones', { accion: 'trabajadores' }), true);
    assert.equal(await ok('licitaciones', { accion: 'registrar_pago', cid: 'cY' }), true);
    assert.notEqual(await ok('licitaciones', { accion: 'listar', texto: 'juan' }), true, 'buscar en todos los proyectos, no');
    assert.equal(await ok('proyectos', { accion: 'finanzas', cid: 'cY' }), true);
    assert.notEqual(await ok('proyectos', { accion: 'archivar' }), true);
    const b = { accion: 'crear', descripcion: 'x' }; assert.equal(await ok('requerimientos', b), true); assert.equal(b.espacio, 'sociedad', 'nace en la sociedad');
    assert.notEqual(await ok('requerimientos', { accion: 'crear', cliente: { cid: 'c1' } }), true);
    assert.equal(await ok('requerimientos', { accion: 'adjuntar', id: 'rS' }), true);
    assert.notEqual(await ok('requerimientos', { accion: 'adjuntar', id: 'rX' }), true);
    assert.notEqual(await ok('requerimientos', { accion: 'editar', id: 'rS', espacio: 'rubik' }), true);
    // requireAuthModulo: dueño pasa todo; socio filtrado; otro, 403
    const res = () => ({ code: 0, status(c) { this.code = c; return this; }, json(j) { this.body = j; return this; } });
    const ra = A.requireAuthModulo(A.REGLAS.compras, { verificar: async (t) => ({ uid: t }), esHub: async (u) => u === 'renzo', participanteDe: async (u) => (u === 'leo' ? require('../../functions/sociedad/participantes.js').participante(true) : null), espacioCliente: ctx.espacioCliente });
    const req = (uid, body) => ({ headers: { authorization: 'Bearer ' + uid }, body });
    assert.equal((await ra(req('renzo', { accion: 'balance_mensual' }), res())).rubik_rol, 'dueño');
    assert.equal((await ra(req('leo', { accion: 'registrar', cid: 'cY' }), res())).rubik_rol, 'socio');
    const r1 = res(); assert.equal(await ra(req('leo', { accion: 'balance_mensual' }), r1), null); assert.equal(r1.code, 403);
    const r2 = res(); assert.equal(await ra(req('intruso', { accion: 'registrar', cid: 'cY' }), r2), null); assert.equal(r2.code, 403);
});

await prueba('socios: dar acceso por correo (cuenta existente o nueva), listar y quitar', async () => {
    const al = crearAlmacenMemoria(datos(), S.RUTAS, S.ARCHIVOS);
    const usuarios = { sergio1: 'sergio@agencia.demo', renzo: 'dueno@demo.bo' };
    const dep = { auth: authFalso(usuarios) };
    const a = (await S.atender(al, { accion: 'agregar_socio', email: 'Sergio@agencia.demo' }, { uid: 'renzo' }, dep)).cuerpo;
    assert.equal(a.uid, 'sergio1'); assert.equal(a.cuenta_nueva, false); assert.equal(al.datos.acceso.sociedad.sergio1.rol, 'socio'); assert.equal(al.datos.acceso.sociedad.sergio1.activo, true);
    const b = (await S.atender(al, { accion: 'agregar_socio', email: 'leonardo@agencia.demo' }, { uid: 'renzo' }, dep)).cuerpo;
    assert.equal(b.cuenta_nueva, true); assert.match(b.siguiente, /Olvidaste/);
    assert.equal((await S.atender(al, { accion: 'agregar_socio', email: 'dueno@demo.bo' }, { uid: 'renzo' }, dep)).status, 409, 'el dueño no se vuelve socio');
    assert.equal((await S.atender(al, { accion: 'agregar_socio', email: 'malo' }, { uid: 'renzo' }, dep)).status, 400);
    const l = (await S.atender(al, { accion: 'socios' }, { uid: 'renzo' }, dep)).cuerpo.participantes.map((s) => s.uid).sort();
    assert.ok(l.includes('sergio1') && l.includes('leo'));
    await S.atender(al, { accion: 'quitar_socio', uid: 'sergio1' }, { uid: 'renzo' }, dep);
    assert.equal((await S.atender(al, { accion: 'quien' }, { uid: 'sergio1' }, dep)).status, 403);
});

await prueba('participantes con alcances: el dueño los registra en la app; operativo y lector ven solo lo suyo', async () => {
    const d = datos(); d.clientes.cY = { nombre: 'Yanbal', espacio: 'sociedad' };
    d.proyectos.cY = { p: { nombre: 'Counter', espacio: 'sociedad', presupuesto: { items: [{ desc: 'a', cant: 1, pu: 900 }] } } };
    const al = crearAlmacenMemoria(d, S.RUTAS, S.ARCHIVOS);
    const usuarios = { ope1: 'ope@taller.demo', lec1: 'lec@demo.bo' };
    const dep = { auth: authFalso(usuarios), finanzas: async () => ({ venta: { final: 1 }, cobrado: {}, gasto: {}, }) };
    const g = (b) => S.atender(al, Object.assign({ accion: 'guardar_participante' }, b), { uid: 'renzo', nombre: 'Renzo' }, dep);
    assert.equal((await g({ email: 'ope@taller.demo', nombre: 'Juan', rol: 'operativo' })).status, 200);
    assert.deepEqual(al.datos.acceso.sociedad.ope1.alcances, { clientes: 'ver', proyecto: 'ver', cronograma: 'editar', disenos: 'ver', requerimientos: 'ver' });
    assert.equal((await g({ email: 'lec@demo.bo', rol: 'personalizado', alcances: { proyecto: 'ver', finanzas: 'ver', presupuesto: 'mal' } })).status, 200);
    assert.deepEqual(al.datos.acceso.sociedad.lec1.alcances, { proyecto: 'ver', finanzas: 'ver' }, 'valores raros se descartan');
    assert.equal((await g({ email: 'x@demo.bo', rol: 'jefe' })).status, 400);
    assert.equal((await g({ email: 'y@demo.bo', rol: 'personalizado', alcances: {} })).status, 400, 'al menos un alcance');
    assert.equal((await S.atender(al, { accion: 'guardar_participante', email: 'z@demo.bo', rol: 'socio' }, { uid: 'ope1' }, dep)).status, 403, 'solo el dueño');
    // operativo: ve proyectos sin montos, no crea clientes ni ve resultados ni propuestas
    const r = (await S.atender(al, { accion: 'resumen' }, { uid: 'ope1' }, dep)).cuerpo;
    assert.equal(r.tipo, 'operativo'); assert.equal(r.proyectos[0].total, undefined, 'sin montos');
    assert.equal((await S.atender(al, { accion: 'crear_cliente', nombre: 'X' }, { uid: 'ope1' }, dep)).status, 403);
    assert.equal((await S.atender(al, { accion: 'resultados' }, { uid: 'ope1' }, dep)).status, 403);
    assert.equal((await S.atender(al, { accion: 'propuestas' }, { uid: 'ope1' }, dep)).status, 403);
    // lector con finanzas: ve montos y resultados
    assert.equal((await S.atender(al, { accion: 'resumen' }, { uid: 'lec1' }, dep)).cuerpo.proyectos[0].total, 900);
    // lista y baja
    const l = (await S.atender(al, { accion: 'participantes' }, { uid: 'renzo' }, dep)).cuerpo;
    assert.ok(l.participantes.some((p) => p.uid === 'ope1' && p.rol === 'operativo')); assert.ok(l.roles.socio && l.grupos.includes('cronograma'));
    await S.atender(al, { accion: 'quitar_participante', uid: 'ope1' }, { uid: 'renzo' }, dep);
    assert.equal((await S.atender(al, { accion: 'resumen' }, { uid: 'ope1' }, dep)).status, 403);
    // APIs del taller: el operativo edita cronograma pero no compra ni cotiza
    const A = require('../../functions/sociedad/acceso.js'), PA = require('../../functions/sociedad/participantes.js');
    const ope = PA.participante({ activo: true, rol: 'operativo', alcances: PA.ROLES.operativo.alcances });
    const ctx = { espacioCliente: async (cid) => (cid === 'cY' ? 'sociedad' : 'rubik'), leer: async () => 'sociedad' };
    assert.notEqual(await A.permitidoSocio(A.REGLAS.compras, { accion: 'registrar', cid: 'cY' }, ctx, ope), true);
    assert.notEqual(await A.permitidoSocio(A.REGLAS.agente, { accion: 'enviar', cid: 'cY' }, ctx, ope), true);
    assert.notEqual(await A.permitidoSocio(A.REGLAS.licitaciones, { accion: 'listar', cid: 'cY' }, ctx, ope), true);
    assert.equal(await A.permitidoSocio(A.REGLAS.requerimientos, { accion: 'archivo', id: 'r1' }, ctx, ope), true);
    const socio = PA.participante(true);
    assert.equal(await A.permitidoSocio(A.REGLAS.compras, { accion: 'registrar', cid: 'cY' }, ctx, socio), true);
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
