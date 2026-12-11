/**
 * Cobros y saldos por el conector (SOLO LECTURA), con la misma fórmula que el panel del proyecto, Tesorería y Kay
 * (functions/proyectos/finanzas.js):
 *   ver_cobros_proyecto { cid, pid } → venta (presupuesto de la versión de trabajo con y sin impuestos, monto de cierre,
 *                                      extras), cobrado, saldo, pagos del cliente, compras a proveedores y contratistas.
 *   ver_saldos { cid? }              → saldo por cobrar de cada proyecto de un cliente (o de todos).
 */
const F = require("../proyectos/finanzas");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (x) => { const n = typeof x === "string" ? parseFloat(x.replace(",", ".")) : Number(x); return isFinite(n) ? n : 0; };
const filas = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, x]) => x && typeof x === "object");
// los mismos estados que cobros_pendientes (functions/cobros/api.js): antes del contrato no hay saldo por cobrar
const PRE_CONTRATO = ["requerimiento", "cotizacion", "propuesta_enviada", "negociando", "borrador", "cancelado"];
const TOL = 0.01;

/** Rutas que leen estas herramientas (además del cerco del conector). */
const RUTAS = F.RUTAS.concat([/^clientes$/, /^clientes\/[^/]+\/nombre$/, /^proyectos\/[^/]+$/, /^cobros\/[A-Za-z0-9_-]+\/medio$/]);

module.exports = function crear({ falla, acotar }) {
    return [
        {
            def: {
                name: "ver_cobros_proyecto",
                title: "Cobros y saldo de un proyecto",
                description: "SOLO LECTURA. Cuánto se le vendió al cliente, cuánto pagó y cuánto le falta (saldo por cobrar) en un proyecto, con la MISMA fórmula que el panel del proyecto y Tesorería: venta = monto de cierre (si hay) o el presupuesto de la versión de trabajo con descuento e impuestos, + extras aprobados; cobrado = los pagos del proyecto. Devuelve también la lista de pagos del cliente (fecha, monto, medio, nota), lo facturado en Tesorería (facturado no es cobrado), las compras a proveedores y lo contratado/pagado a contratistas. No cambia nada.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string", description: "Id del cliente." }, pid: { type: "string", description: "Id del proyecto." },
                }, required: ["cid", "pid"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const al = acotar(almacen, RUTAS);
                let f;
                try { f = await F.calcular(al, e.cid, e.pid); }
                catch (err) { if (err && err.status) falla(err.message.replace(/\.$/, "").toLowerCase()); throw err; }
                const base = `proyectos/${e.cid}/${e.pid}`;
                const [pagos, compras, estado] = await Promise.all([al.leer(`${base}/pagos`), al.leer(`${base}/historial_compras`), al.leer(`${base}/estado`)]);
                const medios = {};
                for (const [, p] of filas(pagos)) {
                    if (p.cobro_id && ID.test(String(p.cobro_id)) && !(p.cobro_id in medios)) medios[p.cobro_id] = await al.leer(`cobros/${p.cobro_id}/medio`).catch(() => null);
                }
                const listaPagos = filas(pagos).map(([id, p]) => ({ id, fecha: String(p.fecha || "").slice(0, 10) || null, monto: r2(p.monto),
                    medio: p.medio || (p.cobro_id ? medios[p.cobro_id] : null) || null, nota: p.nota || null, factura: p.factura || null }))
                    .sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));
                const listaCompras = filas(compras).filter(([, c]) => !c.anulada && c.estado !== "anulada")
                    .map(([id, c]) => ({ id, fecha: String(c.fecha || "").slice(0, 10) || null, proveedor: c.proveedor || null, monto: r2(c.total), nota: c.nota || null }))
                    .sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));
                const v = f.venta;
                const baseImp = r2(v.subtotal - v.descuento);
                return {
                    proyecto: f.proyecto.nombre, estado: typeof estado === "string" ? estado : null, version: v.version || undefined,
                    venta: {
                        presupuesto_sin_impuestos: baseImp, presupuesto_con_impuestos: r2(baseImp * 1.16),
                        impuestos_en_el_presupuesto: v.impuestos > 0 ? "sí (IVA 13% + IT 3%)" : "no",
                        descuento: v.descuento || undefined, monto_cierre: v.monto_cierre || undefined, extras_cliente: v.extras_cliente || undefined,
                        total_a_cobrar: v.final,
                        de_donde: v.monto_cierre ? "monto de cierre + extras aprobados" : `presupuesto ${v.impuestos > 0 ? "con" : "sin"} impuestos + extras aprobados`,
                    },
                    cobrado: f.cobrado.pagos_proyecto,
                    saldo_por_cobrar: f.saldo_por_cobrar,
                    pagos: listaPagos,
                    facturado_tesoreria: f.cobrado.facturado_tesoreria || undefined,
                    proveedores: { compras: f.gasto.compras, detalle: listaCompras.slice(0, 60), mas: listaCompras.length > 60 ? listaCompras.length - 60 : undefined },
                    contratistas: f.contratistas.length ? f.contratistas : undefined,
                    nota: "Solo lectura. Saldo = total a cobrar − pagos registrados del proyecto (Tesorería → Cobros).",
                };
            },
        },
        {
            def: {
                name: "ver_saldos",
                title: "Saldos por cobrar",
                description: "SOLO LECTURA. Saldo por cobrar de cada proyecto (venta − cobrado, la misma fórmula que el panel y Tesorería) de un cliente, o de todos los clientes sin cid. Solo proyectos contratados (no los que están en cotización) y no archivados, con saldo mayor a 0. No cambia nada.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string", description: "Opcional: id del cliente. Sin cid, todos." },
                } },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const al = acotar(almacen, RUTAS);
                let cids;
                if (e.cid) { if (!ID.test(String(e.cid))) falla("cid inválido"); cids = [e.cid]; }
                else cids = Object.keys((await al.leer("clientes")) || {}).filter((k) => ID.test(k));
                const salida = [];
                for (const cid of cids) {
                    const [ps, nom] = await Promise.all([al.leer(`proyectos/${cid}`), al.leer(`clientes/${cid}/nombre`)]);
                    for (const [pid, p] of filas(ps)) {
                        if (p.archivado === true || typeof p.nombre !== "string" || PRE_CONTRATO.includes(p.estado)) continue;
                        const venta = F.venta(p).final;
                        const cobrado = r2(filas(p.pagos).reduce((s, [, x]) => s + num(x.monto), 0));
                        const saldo = r2(venta - cobrado);
                        if (saldo > TOL) salida.push({ cid, cliente: nom || cid, pid, proyecto: p.nombre, estado: p.estado || "planificacion", venta, cobrado, saldo });
                    }
                }
                if (e.cid && !salida.length && !(await al.leer(`clientes/${e.cid}/nombre`))) falla(`no existe el cliente ${e.cid}`);
                salida.sort((a, b) => b.saldo - a.saldo);
                return { saldo_total: r2(salida.reduce((s, x) => s + x.saldo, 0)), proyectos: salida.slice(0, 150), mas: salida.length > 150 ? salida.length - 150 : undefined,
                    nota: "Solo lectura. Para el detalle de pagos de uno: ver_cobros_proyecto." };
            },
        },
    ];
};

module.exports.RUTAS = RUTAS;
