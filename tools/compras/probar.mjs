// Pruebas del módulo de compras (functions/compras/api.js) con la base EN MEMORIA. Datos inventados (el repo es público).
// Uso: cd tools/compras && npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const C = require('../../functions/compras/api.js');
const { crearAlmacenMemoria } = require('../agente/almacen-memoria.cjs');

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);
const DUENO = { uid: 'renzo', rol: 'dueño', nombre: 'Dueño', via: 'app' };
const KAY = { rol: 'compras', nombre: 'Encargado demo', telefono: '+59170000000', via: 'whatsapp' };
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]).toString('base64');

function base(extra) {
    return crearAlmacenMemoria(Object.assign({
        clientes: { cliA: { nombre: 'Cliente Demo' } },
        proyectos: { cliA: { proyA: { nombre: 'Stand Demo', monto_cierre: 10000, gasto_total: 100 } } },
        base_datos: {
            proveedores: { '-Pviejo': { nombre: 'Ferretería Demo', nit: '1234567' } },
            materiales: { 'MDF 18MM': { n: 'MDF 18MM', u: 'plancha', p: 300 } },
        },
        ingresos: { i1: { monto: 5000, fecha: '2026-11-05', proyecto: 'Stand Demo' },
            f1: { is_facturado: true, origen: 'modulo', monto: 3000, fecha: '2026-11-06' }, f2: { is_facturado: true, origen: 'modulo', monto: 9, fecha: '2026-11-06', anulada: true } },
        cobros: { k1: { monto: 3000, fecha: '2026-11-07' }, k2: { monto: 777, fecha: '2026-11-08', anulado: true } },
    }, extra || {}), C.RUTAS, C.ARCHIVOS);
}
const reg = (alm, b, q) => C.atender(alm, { accion: 'registrar', ...b }, q || DUENO);
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.cuerpo)); return r.cuerpo; };
const err = (r, txt) => { assert.notEqual(r.status, 200, 'debía fallar'); if (txt) assert.match(r.cuerpo.error, txt); };

prueba('factura sin proyecto: compra, crédito fiscal, proveedor nuevo por NIT y foto', async () => {
    const alm = base();
    const c = ok(await reg(alm, { idempotencia: 'msg-0001', factura: { nit: '987654321', razon_social: 'Maderas Demo SRL', nro: '55', cuf: 'ABC 123', fecha: '2026-11-10', monto: 450 }, total: 450, foto: { datos_base64: JPG } }));
    const D = alm.datos;
    assert.equal(c.repetida, false);
    assert.equal(c.proveedor_id, 'NIT_987654321');
    assert.equal(D.compras[c.id].mes, '2026-11');
    assert.equal(D.compras[c.id].registrado_por.via, 'app');
    assert.equal(D.compras_facturadas[c.id].nro_factura, '55');
    assert.equal(D.compras_facturadas[c.id].cuf, 'ABC123');
    assert.equal(D.compras_facturadas[c.id].compra_id, c.id);
    assert.equal(D.base_datos.proveedores.NIT_987654321.nombre, 'Maderas Demo SRL');
    assert.equal(D.base_datos.proveedores.NIT_987654321.facturas[c.id].monto, 450);
    assert.ok(alm.archivos.has(`compras/2026-11/${c.id}.jpg`));
    assert.match(D.compras[c.id].comprobante.url, /token=/);
});

prueba('compra de proyecto con ítems: gasto_total con transacción, espejo, precios sin repetidos, proveedor existente por NIT', async () => {
    const alm = base();
    const c = ok(await reg(alm, { idempotencia: 'msg-0002', cid: 'cliA', pid: 'proyA', fecha: '2026-11-12',
        proveedor: { nombre: 'FERRETERIA DEMO', nit: '1234567' },
        items: [{ material: 'mdf 18mm', cantidad: 2, unidad: 'plancha', precio: 310 }, { material: 'Tornillo 2"', cantidad: 100, precio: 0.5 }] }, KAY));
    const D = alm.datos;
    assert.equal(c.proveedor_id, '-Pviejo', 'usa el proveedor que ya existía (mismo NIT)');
    assert.equal(D.compras[c.id].total, 670);
    assert.equal(D.proyectos.cliA.proyA.gasto_total, 770);
    assert.equal(D.proyectos.cliA.proyA.historial_compras[c.id].compra_id, c.id);
    assert.equal(D.base_datos.materiales['MDF 18MM'].p, 310, 'actualiza el registro con espacios');
    assert.equal(D.base_datos.materiales.MDF_18MM, undefined, 'no crea el repetido');
    assert.equal(D.base_datos.materiales['TORNILLO_2"'].n, 'Tornillo 2"');
    assert.equal(D.base_datos.proveedores['-Pviejo'].materiales['MDF 18MM'].precio, 310);
    assert.equal(D.compras[c.id].registrado_por.telefono, '+59170000000');
    assert.equal(D.compras_facturadas, undefined, 'sin factura no hay crédito fiscal');
});

prueba('versión del presupuesto: la compra de proyecto guarda version_id/version_nombre (y su espejo); sin proyecto o sin versión, nada', async () => {
    const alm = base();
    const c = ok(await reg(alm, { idempotencia: 'ver-0001', cid: 'cliA', pid: 'proyA', total: 80, proveedor: { nombre: 'Kiosco Demo' }, version: { id: 'v2', nombre: 'V2 – Aprobada' } }));
    const D = alm.datos;
    assert.equal(D.compras[c.id].version_id, 'v2'); assert.equal(D.compras[c.id].version_nombre, 'V2 – Aprobada');
    assert.equal(D.proyectos.cliA.proyA.historial_compras[c.id].version_id, 'v2');
    const s = ok(await reg(alm, { idempotencia: 'ver-0002', cid: 'cliA', pid: 'proyA', total: 10, proveedor: { nombre: 'Kiosco Demo' } }));
    assert.equal(D.compras[s.id].version_id, undefined, 'sin versión: igual que antes');
    assert.equal(D.proyectos.cliA.proyA.historial_compras[s.id].version_id, undefined);
    const g = ok(await reg(alm, { idempotencia: 'ver-0003', total: 10, proveedor: { nombre: 'Kiosco Demo' }, version: { id: 'v2' } }));
    assert.equal(D.compras[g.id].version_id, undefined, 'sin proyecto no lleva versión');
    const x = ok(await reg(alm, { idempotencia: 'ver-0004', cid: 'cliA', pid: 'proyA', total: 10, proveedor: { nombre: 'Kiosco Demo' }, version: { id: 'v/../x' } }));
    assert.equal(D.compras[x.id].version_id, undefined, 'id inválido: se ignora');
});

prueba('idempotencia: reintentar devuelve la misma compra y no suma dos veces', async () => {
    const alm = base();
    const b = { idempotencia: 'wamid.XYZ', cid: 'cliA', pid: 'proyA', total: 50, proveedor: { nombre: 'Kiosco Demo' } };
    const a = ok(await reg(alm, b)), z = ok(await reg(alm, b));
    assert.equal(z.id, a.id); assert.equal(z.repetida, true);
    assert.equal(Object.keys(alm.datos.compras).length, 1);
    assert.equal(alm.datos.proyectos.cliA.proyA.gasto_total, 150);
});

prueba('reintento después de un corte: completa la compra con el id reservado, sin duplicar', async () => {
    const alm = base();
    const C2 = require('../../functions/compras/api.js');
    const crypto = require('crypto');
    const ki = crypto.createHash('sha256').update('corte-1').digest('hex').slice(0, 40);
    alm.datos.compras_idem = { [ki]: { id: '-Kreservado', creado: 1 } };
    const c = ok(await C2.atender(alm, { accion: 'registrar', idempotencia: 'corte-1', cid: 'cliA', pid: 'proyA', total: 20, proveedor: { nombre: 'X' } }, DUENO));
    assert.equal(c.id, '-Kreservado'); assert.equal(c.repetida, false);
    assert.equal(alm.datos.proyectos.cliA.proyA.gasto_total, 120);
    ok(await C2.atender(alm, { accion: 'registrar', idempotencia: 'corte-1', cid: 'cliA', pid: 'proyA', total: 20, proveedor: { nombre: 'X' } }, DUENO));
    assert.equal(alm.datos.proyectos.cliA.proyA.gasto_total, 120);
});

prueba('validaciones: no escribe nada si algo está mal', async () => {
    const alm = base();
    err(await reg(alm, { total: 10, proveedor: { nombre: 'X' } }), /idempotencia/);
    err(await reg(alm, { idempotencia: 'v-0001', total: 100, items: [{ material: 'A', cantidad: 1, precio: 10 }], proveedor: { nombre: 'X' } }), /no coincide/);
    err(await reg(alm, { idempotencia: 'v-0002', total: 100, factura: { nro: '1' } }), /NIT/);
    err(await reg(alm, { idempotencia: 'v-0003', total: 100, factura: { nit: '123456' } }), /número/);
    err(await reg(alm, { idempotencia: 'v-0004', total: 100, cid: 'cliA', pid: 'noExiste', proveedor: { nombre: 'X' } }), /proyecto/);
    err(await reg(alm, { idempotencia: 'v-0005', total: -5, proveedor: { nombre: 'X' } }), /Total/);
    err(await reg(alm, { idempotencia: 'v-0006', total: 5, fecha: '13/11/2026', proveedor: { nombre: 'X' } }), /Fecha/);
    err(await reg(alm, { idempotencia: 'v-0007', total: 5, proveedor: { nombre: 'X' }, foto: { datos_base64: Buffer.from('hola').toString('base64') } }), /JPG/);
    assert.equal(alm.datos.compras, undefined);
    assert.equal(alm.datos.compras_idem, undefined, 'tampoco reserva idempotencia');
});

prueba('anular: resta del gasto, marca la factura y el espejo; anular dos veces no resta dos veces', async () => {
    const alm = base();
    const c = ok(await reg(alm, { idempotencia: 'an-0001', cid: 'cliA', pid: 'proyA', total: 200, factura: { nit: '1234567', nro: '9', fecha: '2026-11-01' } }));
    assert.equal(alm.datos.proyectos.cliA.proyA.gasto_total, 300);
    err(await C.atender(alm, { accion: 'anular', id: c.id }, DUENO), /motivo/);
    ok(await C.atender(alm, { accion: 'anular', id: c.id, motivo: 'cargada dos veces' }, DUENO));
    const r = ok(await C.atender(alm, { accion: 'anular', id: c.id, motivo: 'otra vez' }, DUENO));
    assert.equal(r.ya_estaba_anulada, true);
    const D = alm.datos;
    assert.equal(D.proyectos.cliA.proyA.gasto_total, 100);
    assert.equal(D.compras[c.id].estado, 'anulada');
    assert.equal(D.compras_facturadas[c.id].anulada, true);
    assert.equal(D.proyectos.cliA.proyA.historial_compras[c.id].anulada, true);
    // reintentar el registro de una compra anulada no la vuelve a sumar
    ok(await reg(alm, { idempotencia: 'an-0001', cid: 'cliA', pid: 'proyA', total: 200, factura: { nit: '1234567', nro: '9', fecha: '2026-11-01' } }));
    assert.equal(D.proyectos.cliA.proyA.gasto_total, 100);
});

prueba('balance mensual (ingresos, compras, contratistas, IVA), sin contar anuladas', async () => {
    const alm = base({ proyectos: { cliA: { proyA: { nombre: 'Stand Demo', monto_cierre: 10000, gasto_total: 0,
        licitaciones: { l1: { estado: 'adjudicado', precio_final: 3000, pagos: { p1: { monto: 1000, fecha: '2026-11-20' }, p2: { monto: 500, fecha: '2026-10-02' } } } } } } } });
    const a = ok(await reg(alm, { idempotencia: 'b-0001', cid: 'cliA', pid: 'proyA', total: 1000, fecha: '2026-11-03', factura: { nit: '1234567', nro: '1', fecha: '2026-11-03' } }));
    ok(await reg(alm, { idempotencia: 'b-0002', total: 200, fecha: '2026-11-04', proveedor: { nombre: 'Kiosco' } }));
    const x = ok(await reg(alm, { idempotencia: 'b-0003', total: 999, fecha: '2026-11-04', proveedor: { nombre: 'Kiosco' } }));
    ok(await C.atender(alm, { accion: 'anular', id: x.id, motivo: 'prueba' }, DUENO));
    ok(await reg(alm, { idempotencia: 'b-0004', total: 70, fecha: '2026-10-30', proveedor: { nombre: 'Kiosco' } }));
    const m = ok(await C.atender(alm, { accion: 'balance_mensual', mes: '2026-11' }, DUENO));
    assert.equal(m.ingresos.total, 8000, 'registro viejo 5000 + cobro 3000; la factura del módulo no suma dos veces');
    assert.equal(m.ingresos.facturado, 3000);
    assert.equal(m.egresos.compras, 1200);
    assert.equal(m.egresos.pagos_contratistas, 1000);
    assert.equal(m.resultado, 5800);
    assert.equal(m.impuestos.monto_facturado, 1000);
    assert.equal(m.impuestos.credito_fiscal_iva_13, 130);
    err(await C.atender(alm, { accion: 'balance_mensual', mes: 'noviembre' }, DUENO), /Mes/);
});

prueba('comprobante PDF e ítems de referencia que no suman exacto', async () => {
    const alm = base();
    const pdf = Buffer.from('%PDF-1.4 demo').toString('base64');
    const c = ok(await reg(alm, { idempotencia: 'pdf-0001', total: 95, proveedor: { nombre: 'Kiosco' }, foto: { datos_base64: pdf },
        items_referencia: true, items: [{ material: 'Lija 220', cantidad: 10, precio: 10 }] }));
    assert.ok(alm.archivos.has(`compras/${alm.datos.compras[c.id].mes}/${c.id}.pdf`));
    assert.equal(alm.datos.compras[c.id].items_diferencia, -5);
    assert.equal(alm.datos.base_datos.materiales.LIJA_220.p, 10);
});

prueba('clave de proveedor: NIT o nombre normalizado; alias de la migración', async () => {
    assert.equal(C.claveProveedor('Ferretería  El Sol', ''), 'NOM_FERRETERIA_EL_SOL');
    assert.equal(C.claveProveedor('x', '12.345-67'), 'NIT_1234567');
    const r = C.buscarProveedor({ NIT_1234567: { nombre: 'A' } }, { NOM_VIEJO: 'NIT_1234567' }, 'Viejo', '');
    assert.deepEqual(r, { clave: 'NIT_1234567', existe: true });
});


prueba('gastos de funcionamiento: alquiler por Kay con recibo, no van a un proyecto, resumen por categoría y balance separado', async () => {
    const alm = base();
    const a = ok(await reg(alm, { idempotencia: 'func-0001', categoria: 'alquiler', total: 3500, fecha: '2026-11-05', proveedor: { nombre: 'Propietario Demo' },
        nota: 'Alquiler taller noviembre', pagado_con: { medio: 'transferencia' }, foto: { datos_base64: JPG } }, KAY));
    ok(await reg(alm, { idempotencia: 'func-0002', categoria: 'servicios', total: 180, fecha: '2026-11-10', nota: 'Luz' }));
    ok(await reg(alm, { idempotencia: 'func-0002b', categoria: 'insumos', total: 0.01, fecha: '2025-01-10', nota: 'Bodega' }));
    ok(await reg(alm, { idempotencia: 'func-0002c', categoria: 'equipamiento', total: 0.01, fecha: '2025-01-11', nota: 'Mesa' }));
    ok(await reg(alm, { idempotencia: 'func-0003', categoria: 'alquiler', total: 3500, fecha: '2026-10-05', nota: 'Alquiler octubre' }));
    ok(await reg(alm, { idempotencia: 'func-0004', cid: 'cliA', pid: 'proyA', total: 200, fecha: '2026-11-12', proveedor: { nombre: 'Kiosco' } }));
    ok(await reg(alm, { idempotencia: 'func-0005', total: 50, fecha: '2026-11-12', proveedor: { nombre: 'Kiosco' } }));
    const c = alm.datos.compras[a.id];
    assert.equal(c.categoria, 'alquiler'); assert.equal(c.proyecto, null); assert.ok(c.comprobante.url); assert.equal(c.registrado_por.via, 'whatsapp');
    assert.equal(alm.datos.proyectos.cliA.proyA.gasto_total, 300, 'el alquiler no suma al proyecto');
    err(await reg(alm, { idempotencia: 'func-0006', categoria: 'alquiler', cid: 'cliA', pid: 'proyA', total: 1 }), /no van a un proyecto/);
    err(await reg(alm, { idempotencia: 'func-0007', categoria: 'sueldos', total: 1 }), /Categoría/);
    const f = ok(await C.atender(alm, { accion: 'funcionamiento', mes: '2026-11', meses: 2 }, DUENO));
    assert.equal(f.total, 3680); assert.deepEqual(f.por_categoria, { alquiler: 3500, servicios: 180 });
    assert.equal(f.gastos.length, 2); assert.equal(f.gastos[0].nota, 'Luz', 'el más reciente primero');
    assert.deepEqual(f.historial.map((h) => [h.mes, h.total]), [['2026-10', 3500], ['2026-11', 3680]]);
    const m = ok(await C.atender(alm, { accion: 'balance_mensual', mes: '2026-11' }, DUENO));
    assert.equal(m.egresos.compras, 3930);
    assert.equal(m.egresos.compras_de_proyectos, 200);
    assert.deepEqual(m.egresos.funcionamiento, { total: 3680, por_categoria: { alquiler: 3500, servicios: 180 } });
    assert.equal(m.egresos.compras_sin_clasificar, 50);
});

prueba('actualizar precios de la base desde la cotización de un proveedor: solo el dueño, clave existente o nuevo, historial', async () => {
    const alm = base();
    const ap = (b, q) => C.atender(alm, { accion: 'actualizar_precios', ...b }, q || { ...DUENO, via: 'whatsapp' });
    const r = ok(await ap({ proveedor: { nombre: 'Ferretería Demo' }, fuente: 'cotización WhatsApp', fecha: '2026-11-26',
        precios: [{ clave: 'mdf 18mm', precio: 330 }, { nuevo: true, material: 'Vidrio bronce 8 mm', unidad: 'm2', precio: 360 }] }));
    assert.equal(r.actualizados, 2);
    const D = alm.datos.base_datos;
    assert.equal(D.materiales['MDF 18MM'].p, 330); assert.equal(D.materiales['MDF 18MM'].proveedor_ref, 'Ferretería Demo');
    assert.deepEqual(r.cambios[0], { clave: 'MDF 18MM', material: 'MDF 18MM', antes: 300, despues: 330, nuevo: false, variacion_pct: 10 });
    const nueva = D.materiales.VIDRIO_BRONCE_8_MM; assert.equal(nueva.p, 360); assert.equal(nueva.u, 'm2'); assert.equal(nueva.origen, 'kay');
    assert.equal(D.proveedores['-Pviejo'].materiales['MDF 18MM'].precio, 330, 'precio por proveedor');
    const h = Object.values(D.historial_cambios); assert.equal(h.length, 2); assert.deepEqual(h[0].cambios.p, { antes: 300, despues: 330 });
    err(await ap({ precios: [{ clave: 'NO EXISTE', precio: 1 }] }), /No existe/);
    err(await ap({ precios: [{ nuevo: true, material: 'MDF 18MM', precio: 1 }] }), /ya está en la base/);
    err(await ap({ precios: [{ material: 'algo', precio: 1 }] }), /falta la clave/);
    err(await ap({ proveedor: { nombre: 'Inventado SRL' }, precios: [{ clave: 'MDF 18MM', precio: 1 }] }), /proveedor/);
    err(await ap({ precios: [{ clave: 'MDF 18MM', precio: 1 }] }, KAY), /Solo el dueño/);
    assert.equal(D.materiales['MDF 18MM'].p, 330, 'los rechazados no escriben nada');
});

prueba('muchas fotos juntas: lote con su foto e idempotencia cada una, factura repetida no se duplica, el resto sigue', async () => {
    const alm = base();
    const fac = (nro, monto) => ({ nit: '3782391012', razon_social: 'JOSE SANTOS LOPEZ', nro, fecha: '2026-11-29', monto });
    const r = ok(await C.atender(alm, { accion: 'registrar_lote', cid: 'cliA', pid: 'proyA', compras: [
        { idempotencia: 'wamid-0001', factura: fac('90', 2030), total: 2030, foto: { datos_base64: JPG } },
        { idempotencia: 'wamid-0002', factura: fac('91', 150), total: 150, foto: { datos_base64: JPG } },
        { idempotencia: 'wamid-0003', factura: fac('090', 2030), total: 2030 },   // la misma 90 en otra foto
        { idempotencia: 'wamid-0004', total: 0 },                                  // ilegible
    ] }, { ...DUENO, via: 'whatsapp' }));
    assert.equal(r.registradas, 2); assert.equal(r.con_error, 2);
    assert.match(r.resultados[2].error, /ya está registrada/); assert.equal(r.resultados[2].status, 409);
    const compras = Object.values(alm.datos.compras || {}).filter((c) => c && c.fecha);
    assert.equal(compras.length, 2); assert.ok(compras.every((c) => c.comprobante && c.comprobante.url || c.factura.nro === '91'));
    assert.equal(alm.datos.proyectos.cliA.proyA.gasto_total, 100 + 2030 + 150);
    // reintento del mismo mensaje: devuelve la misma compra (no es "repetida" de otra foto)
    const re = ok(await reg(alm, { idempotencia: 'wamid-0001', factura: fac('90', 2030), total: 2030, cid: 'cliA', pid: 'proyA' }));
    assert.equal(re.repetida, true);
    // anulada → se puede volver a cargar
    ok(await C.atender(alm, { accion: 'anular', id: r.resultados[1].id, motivo: 'mal cargada' }, DUENO));
    ok(await reg(alm, { idempotencia: 'wamid-0005', factura: fac('91', 150), total: 150, cid: 'cliA', pid: 'proyA' }));
});

prueba('factura de un SOCIO de la sociedad: costo real del proyecto y propuesta de precio, la base no cambia', async () => {
    const alm = base();
    const SOCIO = { uid: 'leo', rol: 'socio', nombre: 'Leonardo', via: 'app' };
    const c = ok(await reg(alm, { idempotencia: 'soc-0001', cid: 'cliA', pid: 'proyA', total: 700, fecha: '2026-12-01', proveedor: { nombre: 'Maderas Demo' },
        items: [{ material: 'MDF 18MM', cantidad: 2, unidad: 'plancha', precio: 350 }] }, SOCIO));
    const D = alm.datos;
    assert.equal(D.base_datos.materiales['MDF 18MM'].p, 300, 'la base no cambia');
    const props = Object.values(D.base_propuestas || {});
    assert.equal(props.length, 1); assert.equal(props[0].precio_actual, 300); assert.equal(props[0].precio_nuevo, 350); assert.equal(props[0].estado, 'pendiente'); assert.equal(props[0].compra_id, c.id);
    assert.equal(D.proyectos.cliA.proyA.gasto_total, 100 + 700, 'costo real en el proyecto');
    ok(await reg(alm, { idempotencia: 'due-0001', cid: 'cliA', pid: 'proyA', total: 360, items: [{ material: 'MDF 18MM', cantidad: 1, unidad: 'plancha', precio: 360 }] }));
    assert.equal(D.base_datos.materiales['MDF 18MM'].p, 360, 'el dueño sí actualiza');
});

prueba('limpiar la base con un precio REAL: parecidos y unificación (cinta LED y transformador 5A)', async () => {
    const alm = base({ base_datos: {
        proveedores: { NOM_LUMED: { nombre: 'LUMED', materiales: { 'TRANSFORMADOR_12V_5_AMP_': { precio: 44, und: 'pza' } } } },
        materiales: {
            CINTA_LED_BLANCA_12V: { n: 'cinta led blanca 12v', u: 'rollo 5m', p: 45 },
            'CINTA_LED_BLANCA_12V_(ROLLO_5M)': { n: 'cinta led blanca 12v (rollo 5m)', u: 'rollo', p: 45, origen: 'agente' },
            'ROLLO DE CINTA LED 12V SMD (5MT)': { n: 'ROLLO DE CINTA LED 12V SMD (5MT)', u: 'rollo', p: 45, mo_receta: [{ mo: 'ELECTRICISTA', medida: 'ml' }] },
            'CINTA LED 12V EXTERIOR': { n: 'CINTA LED 12V EXTERIOR', u: 'ml', p: 25 },
            'TRANSFORMADOR 12V 5 AMP': { n: 'TRANSFORMADOR 12V 5 AMP.', u: 'pza', p: 45 },
            'TRANSFORMADOR_12V_5_AMP_': { n: 'TRANSFORMADOR 12V 5 AMP.', u: 'pza', p: 45, espesor_mm: null },
            'TRANSFORMADOR 12V 12 AMP': { n: 'TRANSFORMADOR 12V 12 AMP.', u: 'pza', p: 100 },
        },
        equivalencias_vw: { e1: { vw: 'fuente 5a', material: 'TRANSFORMADOR_12V_5_AMP_' } },
    } });
    const sim = (b) => C.atender(alm, { accion: 'similares_base', ...b }, DUENO).then((r) => r.cuerpo);
    const t = await sim({ material: 'transformador de 5A metálico' });
    assert.deepEqual(t.parecidos.map((x) => x.clave).sort(), ['TRANSFORMADOR 12V 5 AMP', 'TRANSFORMADOR_12V_5_AMP_'], 'el de 12 A no es el mismo');
    const c = await sim({ clave: 'CINTA_LED_BLANCA_12V' });
    assert.ok(c.parecidos.some((x) => x.clave === 'CINTA_LED_BLANCA_12V_(ROLLO_5M)'));
    const ap = (b, q) => C.atender(alm, { accion: 'actualizar_precios', ...b }, q || { ...DUENO, via: 'whatsapp' });
    const r = ok(await ap({ proveedor: { nombre: 'LUMED' }, fuente: 'compra WhatsApp', precios: [
        { clave: 'CINTA_LED_BLANCA_12V', precio: 45, nombre: 'Cinta LED blanca 12V (rollo 5 m)', reemplaza: ['CINTA_LED_BLANCA_12V_(ROLLO_5M)', 'ROLLO DE CINTA LED 12V SMD (5MT)'] },
        { clave: 'TRANSFORMADOR 12V 5 AMP', precio: 50, reemplaza: ['TRANSFORMADOR_12V_5_AMP_'] },
    ] }));
    assert.equal(r.unificados, 3);
    const M = alm.datos.base_datos.materiales;
    assert.equal(M.CINTA_LED_BLANCA_12V.n, 'Cinta LED blanca 12V (rollo 5 m)');
    assert.deepEqual(M.CINTA_LED_BLANCA_12V.mo_receta, [{ mo: 'ELECTRICISTA', medida: 'ml' }], 'hereda la receta del repetido');
    assert.equal(M['CINTA_LED_BLANCA_12V_(ROLLO_5M)'], undefined); assert.equal(M['ROLLO DE CINTA LED 12V SMD (5MT)'], undefined);
    assert.equal(M['CINTA LED 12V EXTERIOR'].p, 25, 'lo que no se nombró no se toca');
    assert.equal(M['TRANSFORMADOR 12V 5 AMP'].p, 50); assert.equal(M['TRANSFORMADOR_12V_5_AMP_'], undefined);
    assert.equal(M['TRANSFORMADOR 12V 12 AMP'].p, 100);
    assert.equal(alm.datos.base_datos.equivalencias_vw.e1.material, 'TRANSFORMADOR 12V 5 AMP', 'la equivalencia apunta al real');
    const P = alm.datos.base_datos.proveedores.NOM_LUMED.materiales;
    assert.equal(P['TRANSFORMADOR 12V 5 AMP'].precio, 50); assert.equal(P['TRANSFORMADOR_12V_5_AMP_'], undefined);
    const H = Object.values(alm.datos.base_datos.historial_cambios);
    const borrado = H.find((h) => h.ruta === 'base_datos/materiales/ROLLO DE CINTA LED 12V SMD (5MT)');
    assert.equal(borrado.reemplazado_por, 'CINTA_LED_BLANCA_12V'); assert.equal(borrado.borrado.n, 'ROLLO DE CINTA LED 12V SMD (5MT)', 'copia completa para recuperarlo');
    // reglas
    err(await ap({ precios: [{ clave: 'CINTA LED 12V EXTERIOR', precio: 26, reemplaza: ['NO_EXISTE'] }] }), /no existe/);
    err(await ap({ precios: [{ clave: 'CINTA LED 12V EXTERIOR', precio: 26, reemplaza: ['TRANSFORMADOR 12V 12 AMP'] }, { clave: 'TRANSFORMADOR 12V 12 AMP', precio: 1 }] }), /dos veces|repetida/);
    err(await ap({ precios: [{ clave: 'CINTA LED 12V EXTERIOR', precio: 26, reemplaza: ['TRANSFORMADOR 12V 12 AMP'] }] }, KAY), /Solo el dueño/);
    assert.equal(M['TRANSFORMADOR 12V 12 AMP'].p, 100, 'nada cambió con los rechazados');
});

prueba('dar de baja en la base algo inventado sin reemplazo: solo el dueño, copia completa en el historial', async () => {
    const alm = base({ base_datos: {
        proveedores: { NOM_X: { nombre: 'X', materiales: { 'MDF 5MM PLANCHA 1_22X2_44': { precio: 150 } } } },
        materiales: { 'MDF 5MM PLANCHA 1_22X2_44': { n: 'MDF 5MM PLANCHA 1_22X2_44', u: 'plancha', p: 150, origen: 'agente' }, MDF_18_EGGER: { n: 'MDF 18 mm Egger', u: 'plancha', p: 599, mo_receta: [{ mo: 'CORTE_CNC', medida: 'm2' }] } },
        mano_obra: { CORTE_CNC: { n: 'Corte CNC', u: 'm2', p: 30 }, PINTURA_VIEJA: { n: 'Pintura inventada', u: 'm2', p: 9 } },
        equivalencias_vw: { e1: { vw: 'mdf 5', material: 'MDF 5MM PLANCHA 1_22X2_44' } },
    } });
    const baja = (b, q) => C.atender(alm, { accion: 'dar_de_baja', ...b }, q || { ...DUENO, via: 'whatsapp' });
    err(await baja({ claves: ['MDF 5MM PLANCHA 1_22X2_44'], motivo: 'inventado' }, KAY), /Solo el dueño/);
    err(await baja({ claves: ['MDF 5MM PLANCHA 1_22X2_44'] }), /motivo/);
    err(await baja({ claves: ['NO_EXISTE'], motivo: 'x inventado' }), /No existe/);
    err(await baja({ nodo: 'mano_obra', claves: ['CORTE_CNC'], motivo: 'no va más' }), /receta/);
    const r = ok(await baja({ claves: ['MDF 5MM PLANCHA 1_22X2_44'], motivo: 'inventado: el MDF de 5 mm real todavía no está cargado' }));
    assert.equal(r.dados_de_baja[0].equivalencias_quitadas, 1);
    const D = alm.datos.base_datos;
    assert.equal(D.materiales['MDF 5MM PLANCHA 1_22X2_44'], undefined); assert.ok(D.materiales.MDF_18_EGGER, 'lo demás queda');
    assert.equal((D.equivalencias_vw || {}).e1, undefined); assert.equal((D.proveedores.NOM_X.materiales || {})['MDF 5MM PLANCHA 1_22X2_44'], undefined);
    const h = Object.values(D.historial_cambios).find((x) => x.ruta === 'base_datos/materiales/MDF 5MM PLANCHA 1_22X2_44');
    assert.equal(h.borrado.p, 150); assert.equal(h.equivalencias_quitadas.e1.vw, 'mdf 5'); assert.match(h.que, /sin reemplazo/);
    ok(await baja({ nodo: 'mano_obra', claves: ['PINTURA_VIEJA'], motivo: 'inventada' }));
    assert.equal(D.mano_obra.PINTURA_VIEJA, undefined);
});

let n = 0;
for (const [nombre, fn] of pruebas) {
    try { await fn(); n++; console.log('ok  ', nombre); }
    catch (e) { console.log('FALLA', nombre, '\n', e); process.exitCode = 1; }
}
console.log(`\n${n}/${pruebas.length} pruebas OK`);
