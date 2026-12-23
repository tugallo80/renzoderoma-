// Pruebas de functions/recuperar con la base EN MEMORIA y un lector FALSO (gasto cero: nunca llama a la IA).
// Datos inventados. Uso: cd tools/recuperar && npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('../../functions/recuperar/api.js');
const Compras = require('../../functions/compras/api.js');
const Lic = require('../../functions/licitaciones/api.js');
const Rend = require('../../functions/rendiciones/api.js');
const { crearAlmacenMemoria } = require('../agente/almacen-memoria.cjs');

const DUENO = { uid: 'renzo', rol: 'dueño', nombre: 'Dueño', via: 'app' };
const foto = (n) => ({ datos_base64: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('foto-' + n)]).toString('base64') });

function datos() {
    return {
        clientes: { cliA: { nombre: 'Cliente Demo' } },
        proyectos: { cliA: { proyA: { nombre: 'Stand Demo', licitaciones: { lic1: { worker_id: 'w1', worker_name: 'Maestro Demo', estado: 'aprobado', precio_final: 1000,
            pagos: { pg1: { monto: 500, fecha: '2026-12-09', concepto: 'Anticipo QR trans. 470000001', nro: '470000001' } } } } } } },
        personal: { w1: { nombre: 'Maestro Demo', solicitudes: { lic1: { pagos: { pg1: { monto: 500 } } } } } },
        compras: {
            c1: { fecha: '2026-12-11', total: 2310.06, proveedor_nombre: 'Ferretería Demo', nota: 'Pago QR trans. 472113480', estado: 'registrada', mes: '2026-12',
                factura: { nro: '5849', nit: '1028373024' }, proyecto: { cid: 'cliA', pid: 'proyA', nombre: 'Stand Demo' }, comprobante: null },
            c2: { fecha: '2026-12-16', total: 180, proveedor_nombre: 'Paola Demo', nota: 'Sin factura', estado: 'registrada', mes: '2026-12', comprobante: null },
            c3: { fecha: '2026-12-16', total: 180, proveedor_nombre: 'Otro Demo', nota: 'Sin factura', estado: 'registrada', mes: '2026-12', comprobante: null },
            c4: { fecha: '2026-12-01', total: 95, proveedor_nombre: 'Luces Demo', estado: 'anulada', mes: '2026-12' },
        },
        caja_chica: { w1: { depositos: { d1: { fecha: '2026-12-16', monto: 800, concepto: 'Depósito QR', nro: '476338470' } } } },
    };
}
const TODAS = R.RUTAS.concat(Compras.RUTAS, Lic.RUTAS, Rend.RUTAS);
const ARCH = R.ARCHIVOS.concat(Compras.ARCHIVOS, Lic.ARCHIVOS, Rend.ARCHIVOS);

function armar(lecturas) {
    const alm = crearAlmacenMemoria(datos(), TODAS, ARCH);
    let llamadas = 0;
    const deps = {
        leer: async (buf) => { llamadas++; const k = buf.toString().slice(4); if (!(k in lecturas)) throw new Error('ilegible'); return lecturas[k]; },
        modulos: {
            compras: (b) => Compras.atender(alm, b, DUENO),
            licitaciones: (b) => Lic.atender(alm, b, DUENO),
            rendiciones: (b) => Rend.atender(alm, b, DUENO),
        },
    };
    deps.proponer = async (c) => (armar.decidir ? armar.decidir(c) : { accion: 'nada' });
    const api = (b) => R.atender(alm, b, DUENO, deps);
    return { alm, api, llamadas: () => llamadas };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.cuerpo)); return r.cuerpo; };

const LECT = {
    'foto-a': { tipo: 'qr', monto: '2.310,06', fecha: '2026-12-11', nro_transaccion: '472113480', beneficiario: 'Ferreteria Demo' },
    'foto-b': { tipo: 'qr', monto: 180, fecha: '2026-12-16', beneficiario: 'Paola Demo' },
    'foto-c': { tipo: 'qr', monto: 500, fecha: '2026-12-09', nro_transaccion: '470000001' },
    'foto-d': { tipo: 'qr', monto: 800, fecha: '2026-12-16', nro_transaccion: '476338470' },
    'foto-e': { tipo: 'factura', monto: 77, fecha: '2026-12-12', nro_factura: '1', nit: '998877', emisor: 'Nadie' },
    'foto-f': { es_comprobante: false },
    'foto-g': { tipo: 'qr', monto: 95, fecha: '2026-12-01' },
};

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);

prueba('lee, cruza y clasifica: segura por nro, probable por monto, sin registro, no comprobante, error', async () => {
    const { api, alm, llamadas } = armar(LECT);
    const { lote } = ok(await api({ accion: 'crear_lote', nombre: 'Chat con Kay' }));
    for (const k of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) ok(await api({ accion: 'leer', lote, foto: foto(k), archivo: { nombre: `IMG-${k}.jpg`, fecha: '2026-12-16', autor: 'Renzo' } }));
    ok(await api({ accion: 'leer', lote, foto: foto('zz') }));   // ilegible
    assert.equal(llamadas(), 8);
    const v = ok(await api({ accion: 'ver', lote }));
    const por = Object.fromEntries(v.archivos.map((a) => [a.origen.nombre || 'zz', a]));
    assert.deepEqual(por['IMG-a.jpg'].candidatos[0].destino, { tipo: 'compra', id: 'c1' });
    assert.equal(por['IMG-a.jpg'].candidatos[0].confianza, 'segura');
    assert.equal(por['IMG-a.jpg'].lectura.monto, 2310.06);
    // dos compras de 180 el mismo día: la del nombre que coincide va primero, pero el empate evita "segura"? (15 de diferencia)
    assert.deepEqual(por['IMG-b.jpg'].candidatos[0].destino, { tipo: 'compra', id: 'c2' });
    assert.notEqual(por['IMG-b.jpg'].candidatos[0].confianza, 'segura');
    assert.deepEqual(por['IMG-c.jpg'].candidatos[0].destino, { tipo: 'pago', cid: 'cliA', pid: 'proyA', lid: 'lic1', pago: 'pg1' });
    assert.equal(por['IMG-c.jpg'].candidatos[0].confianza, 'segura');
    assert.deepEqual(por['IMG-d.jpg'].candidatos[0].destino, { tipo: 'rendicion', worker_id: 'w1', mov: 'deposito', id: 'd1' });
    assert.equal(por['IMG-e.jpg'].candidatos.length, 0);
    assert.equal(por['IMG-f.jpg'].lectura.es_comprobante, false);
    assert.equal(por['IMG-g.jpg'].candidatos.length, 0, 'la compra anulada no se propone');
    assert.equal(por.zz.estado, 'error');
    assert.equal(v.resumen.total, 8);
    assert.equal(v.resumen.seguros, 3);
    assert.equal(v.resumen.sin_registro, 2);
    assert.equal(v.resumen.no_comprobante, 1);
    assert.equal(v.resumen.errores, 1);
    // nada se pegó solo
    assert.equal(alm.datos.compras.c1.comprobante, null);
});

prueba('la misma foto no se vuelve a leer (ni en el mismo lote ni en otro)', async () => {
    const { api, llamadas } = armar(LECT);
    const { lote } = ok(await api({ accion: 'crear_lote' }));
    ok(await api({ accion: 'leer', lote, foto: foto('a') }));
    const r = ok(await api({ accion: 'leer', lote, foto: foto('a') }));
    assert.equal(r.repetida, true);
    const { lote: otro } = ok(await api({ accion: 'crear_lote' }));
    const r2 = ok(await api({ accion: 'leer', lote: otro, foto: foto('a') }));
    assert.equal(r2.lectura.nro_transaccion, '472113480');
    assert.equal(llamadas(), 1);
});

prueba('aplicar pega en compra, pago y rendición; no pisa; el destino usado no se propone de nuevo', async () => {
    const { api, alm } = armar(LECT);
    const { lote } = ok(await api({ accion: 'crear_lote' }));
    const sha = {};
    for (const k of ['a', 'c', 'd']) sha[k] = ok(await api({ accion: 'leer', lote, foto: foto(k) })).sha;
    const D = alm.datos;
    ok(await api({ accion: 'aplicar', lote, sha: sha.a, destino: { tipo: 'compra', id: 'c1' } }));
    assert.match(D.compras.c1.comprobante.url, /token=/);
    assert.equal(D.proyectos.cliA.proyA.historial_compras, undefined, 'sin espejo no se crea uno a medias');
    ok(await api({ accion: 'aplicar', lote, sha: sha.c, destino: { tipo: 'pago', cid: 'cliA', pid: 'proyA', lid: 'lic1', pago: 'pg1' } }));
    assert.match(D.proyectos.cliA.proyA.licitaciones.lic1.pagos.pg1.comprobante, /token=/);
    assert.equal(D.personal.w1.solicitudes.lic1.pagos.pg1.comprobante, D.proyectos.cliA.proyA.licitaciones.lic1.pagos.pg1.comprobante);
    ok(await api({ accion: 'aplicar', lote, sha: sha.d, destino: { tipo: 'rendicion', worker_id: 'w1', mov: 'deposito', id: 'd1' } }));
    assert.ok(D.caja_chica.w1.depositos.d1.comprobante);
    // otra vez: ya aplicado
    assert.equal(ok(await api({ accion: 'aplicar', lote, sha: sha.a, destino: { tipo: 'compra', id: 'c1' } })).ya_aplicado, true);
    // otra foto al mismo destino con foto: 409 de compras
    const s2 = ok(await api({ accion: 'leer', lote, foto: foto('b') })).sha;
    const r = await api({ accion: 'aplicar', lote, sha: s2, destino: { tipo: 'compra', id: 'c1' } });
    assert.equal(r.status, 409);
    const v = ok(await api({ accion: 'ver', lote }));
    assert.equal(v.resumen.aplicados, 3);
    const b = v.archivos.find((a) => a.sha === s2);
    assert.ok(!b.candidatos.some((c) => c.destino.id === 'c1'));
});

prueba('una foto que dio error se vuelve a leer; el mismo chat sigue en el mismo lote', async () => {
    const lect = {};
    const { api, llamadas } = armar(lect);
    const { lote } = ok(await api({ accion: 'crear_lote', nombre: 'Chat X', reusar: true }));
    const s = ok(await api({ accion: 'leer', lote, foto: foto('h') }));
    assert.ok(s.error);
    lect['foto-h'] = { tipo: 'qr', monto: 10, fecha: '2026-12-01' };
    const { lote: mismo, reusado } = ok(await api({ accion: 'crear_lote', nombre: 'Chat X', reusar: true }));
    assert.equal(mismo, lote); assert.equal(reusado, true);
    const s2 = ok(await api({ accion: 'leer', lote, foto: foto('h') }));
    assert.equal(s2.lectura.monto, 10);
    assert.equal(ok(await api({ accion: 'leer', lote, foto: foto('h') })).repetida, true);
    assert.equal(llamadas(), 2);
    assert.equal(ok(await api({ accion: 'ver', lote })).resumen.errores, 0);
});

prueba('la IA propone y el dueño ejecuta: pegar en un candidato, registrar compra, registrar pago, nada', async () => {
    const { api, alm } = armar(Object.assign({}, LECT, { 'foto-p': { tipo: 'qr', monto: 300, fecha: '2026-12-17', nro_transaccion: '478000001', beneficiario: 'Maestro Demo' } }));
    const { lote } = ok(await api({ accion: 'crear_lote' }));
    const sb = ok(await api({ accion: 'leer', lote, foto: foto('b'), archivo: { texto: 'paola vinil' } })).sha;
    const se = ok(await api({ accion: 'leer', lote, foto: foto('e'), archivo: { texto: 'stand demo' } })).sha;
    const sp = ok(await api({ accion: 'leer', lote, foto: foto('p') })).sha;
    const sf = ok(await api({ accion: 'leer', lote, foto: foto('f') })).sha;
    let visto = null;
    armar.decidir = (c) => {
        visto = c;
        if (c.lectura.monto === 180) return { accion: 'pegar', candidato: 1, por_que: 'prueba' };
        if (c.lectura.monto === 77) return { accion: 'registrar_compra', cid: 'cliA', pid: 'proyA', proveedor: 'Nadie SRL', nota: 'vinil' };
        if (c.lectura.monto === 300) return { accion: 'registrar_pago', cid: 'cliA', pid: 'proyA', lid: 'lic1', concepto: 'A cuenta' };
        return { accion: 'registrar_compra', cid: 'inventado', pid: 'x' };
    };
    const pb = ok(await api({ accion: 'proponer', lote, sha: sb })).propuesta;
    assert.equal(pb.accion, 'pegar');
    assert.equal(visto.proyectos[0].nombre, 'Stand Demo');
    assert.equal(visto.licitaciones[0].lid, 'lic1');
    assert.deepEqual(pb.destino, { tipo: 'compra', id: 'c3' });
    assert.equal(ok(await api({ accion: 'proponer', lote, sha: se })).propuesta.accion, 'registrar_compra');
    assert.equal(ok(await api({ accion: 'proponer', lote, sha: sp })).propuesta.trabajador, 'Maestro Demo');
    assert.equal((await api({ accion: 'proponer', lote, sha: sf })).status, 400, 'no comprobante: no se propone');
    // un proyecto inventado por la IA no pasa
    armar.decidir = () => ({ accion: 'registrar_compra', cid: 'inventado', pid: 'x' });
    const s9 = ok(await api({ accion: 'leer', lote, foto: foto('g') })).sha;
    assert.equal(ok(await api({ accion: 'proponer', lote, sha: s9 })).propuesta.accion, 'nada');
    assert.equal((await api({ accion: 'ejecutar', lote, sha: s9 })).status, 400);
    // nada se hizo todavía
    const D = alm.datos;
    assert.equal(D.compras.c3.comprobante, null);
    const v = ok(await api({ accion: 'ver', lote }));
    assert.equal(v.archivos.find((a) => a.sha === se).propuesta.proyecto, 'Stand Demo');
    // ejecutar
    ok(await api({ accion: 'ejecutar', lote, sha: sb }));
    assert.match(D.compras.c3.comprobante.url, /token=/);
    const re = ok(await api({ accion: 'ejecutar', lote, sha: se }));
    const nueva = D.compras[re.destino.id];
    assert.equal(nueva.total, 77); assert.equal(nueva.proyecto.pid, 'proyA'); assert.equal(nueva.factura.nro, '1');
    assert.match(nueva.nota, /Recuperado del WhatsApp/); assert.ok(nueva.comprobante.url);
    assert.equal(ok(await api({ accion: 'ejecutar', lote, sha: se })).ya_aplicado, true);
    const rp = ok(await api({ accion: 'ejecutar', lote, sha: sp }));
    const pago = D.proyectos.cliA.proyA.licitaciones.lic1.pagos[rp.destino.pago];
    assert.equal(pago.monto, 300); assert.equal(pago.nro, '478000001'); assert.ok(pago.comprobante);
    assert.equal(ok(await api({ accion: 'ver', lote })).resumen.aplicados, 3);
    D.compras.c1.comprobante = { url: 'https://x/y.jpg' };
    // la IA elige uno que ya tiene foto: queda como 'ya estaba' y ejecutar solo lo archiva
    armar.decidir = () => ({ accion: 'pegar', candidato: 0 });
    const sa = ok(await api({ accion: 'leer', lote, foto: foto('a') })).sha;
    assert.equal(ok(await api({ accion: 'proponer', lote, sha: sa })).propuesta.accion, 'ya_estaba');
    const antes = JSON.stringify(D.compras.c1);
    assert.equal(ok(await api({ accion: 'ejecutar', lote, sha: sa })).ya_estaba, true);
    assert.equal(JSON.stringify(D.compras.c1), antes, 'no toca la compra');
    armar.decidir = null;
});

prueba('el mismo archivo del chat subido desde otro aparato cuenta una vez', async () => {
    const { api, llamadas } = armar(LECT);
    const { lote } = ok(await api({ accion: 'crear_lote' }));
    ok(await api({ accion: 'leer', lote, foto: foto('a'), archivo: { nombre: 'IMG-1.jpg' } }));
    const r = ok(await api({ accion: 'leer', lote, foto: foto('c'), archivo: { nombre: 'IMG-1.jpg' } }));
    assert.equal(r.repetida, true);
    assert.equal(llamadas(), 1);
    assert.equal(ok(await api({ accion: 'ver', lote })).resumen.total, 1);
});

prueba('decidir (Claude por el conector): pegar por destino, registrar, inválida no hace nada, descartar', async () => {
    const { api, alm } = armar(LECT);
    const { lote } = ok(await api({ accion: 'crear_lote' }));
    const sb = ok(await api({ accion: 'leer', lote, foto: foto('b') })).sha;
    const se = ok(await api({ accion: 'leer', lote, foto: foto('e') })).sha;
    const sf = ok(await api({ accion: 'leer', lote, foto: foto('g') })).sha;
    const s1 = ok(await api({ accion: 'leer', lote, foto: foto('a') })).sha;
    const r = ok(await api({ accion: 'decidir', lote, sha: sb, decision: { accion: 'pegar', destino: { tipo: 'compra', id: 'c3' } } }));
    assert.deepEqual(r.destino, { tipo: 'compra', id: 'c3' });
    assert.ok(alm.datos.compras.c3.comprobante.url);
    const r2 = ok(await api({ accion: 'decidir', lote, sha: se, decision: { accion: 'registrar_compra', categoria: 'insumos', proveedor: 'Nadie' } }));
    assert.equal(alm.datos.compras[r2.destino.id].categoria, 'insumos');
    const r3 = ok(await api({ accion: 'decidir', lote, sha: sf, decision: { accion: 'registrar_pago', cid: 'cliA', pid: 'proyA', lid: 'noexiste' } }));
    assert.equal(r3.ok, false);
    ok(await api({ accion: 'decidir', lote, sha: s1, decision: { accion: 'descartar' } }));
    assert.equal(ok(await api({ accion: 'ver', lote })).resumen.descartados, 1);
});

prueba('descartar y deshacer; validaciones', async () => {
    const { api } = armar(LECT);
    const { lote } = ok(await api({ accion: 'crear_lote' }));
    const s = ok(await api({ accion: 'leer', lote, foto: foto('f') })).sha;
    ok(await api({ accion: 'descartar', lote, sha: s }));
    assert.equal(ok(await api({ accion: 'ver', lote })).resumen.descartados, 1);
    ok(await api({ accion: 'descartar', lote, sha: s, deshacer: true }));
    assert.equal(ok(await api({ accion: 'ver', lote })).resumen.descartados, 0);
    assert.equal((await api({ accion: 'leer', lote: 'noexiste', foto: foto('a') })).status, 404);
    assert.equal((await api({ accion: 'leer', lote, foto: { datos_base64: Buffer.from('hola').toString('base64') } })).status, 400);
    assert.equal((await api({ accion: 'aplicar', lote, sha: s, destino: { tipo: 'otro' } })).status, 400);
    assert.equal((await api({ accion: 'nada' })).status, 400);
    assert.equal(ok(await api({ accion: 'lotes' })).lotes.length, 1);
});

prueba('limpiarLectura: montos con coma, fechas malas y nro con letras', () => {
    const l = R.limpiarLectura({ monto: '1.152,50', fecha: '16/12/2026', nro_transaccion: 'Nro. 476-338-470', es_comprobante: 'x' });
    assert.equal(l.fecha, null);
    assert.equal(l.nro_transaccion, '476338470');
    assert.equal(l.es_comprobante, true);
    assert.equal(R.limpiarLectura({ monto: '1152.5' }).monto, 1152.5);
    assert.equal(R.limpiarLectura({ monto: '1152,5' }).monto, 1152.5);
    assert.equal(R.limpiarLectura({ monto: '2,310.06' }).monto, 2310.06);
    assert.equal(R.limpiarLectura({ monto: 'Bs 1,300' }).monto, 1300);
    assert.equal(R.limpiarLectura({ monto: 60.6 }).monto, 60.6);
});

prueba('bandeja de WhatsApp: guarda por ref, pega sola solo con nro + monto, barre lo que llega después y avisa a las 24 h una vez', async () => {
    const B = require('../../functions/recuperar/bandeja.js');
    const alm = crearAlmacenMemoria(datos(), TODAS.concat(B.RUTAS, [/^avisos_kay(\/|$)/]), ARCH);
    let lecturas = 0;
    const deps = {
        leer: async (buf) => { lecturas++; const k = buf.toString().slice(4); if (!(k in LECT)) throw new Error('ilegible'); return LECT[k]; },
        modulos: { compras: (b) => Compras.atender(alm, b, DUENO), licitaciones: (b) => Lic.atender(alm, b, DUENO), rendiciones: (b) => Rend.atender(alm, b, DUENO) },
    };
    const arch = { nombre: 'foto-whatsapp.jpg', fecha: '2026-12-11', texto: 'para el stand' };
    // nro de transacción + monto → se pega sola en la compra
    const a = await B.guardar(alm, { ref: 'wamid.A', foto: foto('a'), archivo: arch }, DUENO, deps);
    assert.deepEqual(a.pegado_en.destino, { tipo: 'compra', id: 'c1' });
    assert.ok(alm.datos.compras.c1.comprobante, 'la compra tiene la foto');
    // mismo mensaje otra vez: no se vuelve a leer ni a pegar
    const a2 = await B.guardar(alm, { ref: 'wamid.A', foto: foto('a'), archivo: arch }, DUENO, deps);
    assert.equal(a2.repetida, true); assert.ok(a2.ya_pegado); assert.equal(lecturas, 1);
    // mismo nombre de archivo, otro mensaje: NO se junta con la anterior
    const b = await B.guardar(alm, { ref: 'wamid.B', foto: foto('b'), archivo: arch }, DUENO, deps);
    assert.notEqual(b.sha, a.sha); assert.equal(b.pegado_en, undefined, 'solo monto (dos compras de 180): no se pega');
    assert.ok(b.candidatos.length >= 2);
    // el pago de la licitación con su nro
    const c = await B.guardar(alm, { ref: 'wamid.C', foto: foto('c'), archivo: arch }, DUENO, deps);
    assert.equal(c.pegado_en.destino.tipo, 'pago');
    // llega primero la factura, después se registra la compra: el barrido la pega
    const e = await B.guardar(alm, { ref: 'wamid.E', foto: foto('e'), archivo: arch }, DUENO, deps);
    assert.equal(e.pegado_en, undefined);
    alm.datos.compras.c9 = { fecha: '2026-12-12', total: 77, proveedor_nombre: 'Nadie', estado: 'registrada', mes: '2026-12', factura: { nro: '1', nit: '998877' }, comprobante: null };
    const r1 = await B.barrer(alm, DUENO, deps, { forzar: true });
    assert.deepEqual(r1.pegados.map((x) => x.en.destino), [{ tipo: 'compra', id: 'c9' }]);
    assert.equal(r1.avisados, 0, 'menos de 24 h: no avisa');
    assert.equal((await B.barrer(alm, DUENO, deps)).reciente, true, 'cada 3 h como mucho');
    // 25 h después: avisa la de 180 que sigue sin movimiento, una sola vez
    alm.avanzar(25 * 3600 * 1000);
    const r2 = await B.barrer(alm, DUENO, deps);
    assert.equal(r2.avisados, 1); assert.equal(r2.pendientes, 1);
    const av = Object.values(alm.datos.avisos_kay);
    assert.equal(av.length, 1); assert.equal(av[0].tipo, 'comprobantes_sin_movimiento'); assert.match(av[0].texto, /Bs 180/);
    alm.avanzar(4 * 3600 * 1000);
    assert.equal((await B.barrer(alm, DUENO, deps)).avisados, 0);
    // resolver por ref o por sha; marcar usado
    const x = await B.resolver(alm, 'wamid.B');
    assert.equal(x.sha, b.sha); assert.ok(x.buf.length);
    assert.equal((await B.resolver(alm, b.sha)).sha, b.sha);
    await assert.rejects(B.resolver(alm, 'wamid.NO'), /No encontré/);
    await B.marcarUsado(alm, b.sha, { via: 'modificar_licitacion', id: 'pgX' });
    assert.equal((await B.resolver(alm, 'wamid.B')).aplicado.via, 'modificar_licitacion');
    assert.equal((await B.barrer(alm, DUENO, deps, { forzar: true })).pendientes, 0, 'usado: ya no es pendiente');
    // Kay la pegó por su cuenta: por ref, o el barrido ve que el movimiento exacto ya tiene foto
    const d = await B.guardar(alm, { ref: 'wamid.D', foto: foto('d'), archivo: arch }, DUENO, deps);
    assert.ok(d.pegado_en, 'depósito de rendición por nro');
    alm.datos.compras.c10 = { fecha: '2026-12-20', total: 33, proveedor_nombre: 'Kay Demo', nota: 'QR trans. 999000111', estado: 'registrada', mes: '2026-12', comprobante: { url: 'https://x' } };
    LECT['foto-h'] = { tipo: 'qr', monto: 33, fecha: '2026-12-20', nro_transaccion: '999000111' };
    const h = await B.guardar(alm, { ref: 'wamid.H', foto: foto('h'), archivo: arch }, DUENO, deps);
    assert.equal(h.pegado_en, undefined);
    await B.barrer(alm, DUENO, deps, { forzar: true });
    assert.equal((await B.resolver(alm, h.sha)).aplicado.via, 'ya_tenia_foto');
    LECT['foto-i'] = { tipo: 'factura', monto: 1, fecha: '2026-12-20' };
    const i = await B.guardar(alm, { ref: 'wamid.I', foto: foto('i'), archivo: arch }, DUENO, deps);
    assert.equal(await B.marcarPorRef(alm, 'wamid.I', { via: 'registrar_compra', id: 'cX' }), true);
    assert.equal((await B.resolver(alm, i.sha)).aplicado.via, 'registrar_compra');
    assert.equal(await B.marcarPorRef(alm, 'wamid.NADA', {}), false);
});

let fallas = 0;
for (const [n, fn] of pruebas) {
    try { await fn(); console.log('✔', n); } catch (e) { fallas++; console.log('✘', n, '\n ', e.stack || e.message); }
}
console.log(`\n${pruebas.length - fallas}/${pruebas.length}`);
process.exit(fallas ? 1 : 0);
