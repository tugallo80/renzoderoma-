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
        {
            def: {
                name: "estado_cuenta_cliente",
                title: "Estado de cuenta de un cliente",
                description: "SOLO LECTURA. Estado de cuenta de un cliente con la MISMA fórmula de Tesorería → Cobros (ver_cobros_proyecto): recorre TODOS sus proyectos (espacio Rubik y sociedad, sin saltarse ninguno) y por cada uno da la venta (monto de cierre, o presupuesto de la versión de trabajo con descuento e impuestos, + extras aprobados), lo cobrado, el saldo y cada cobro (fecha, monto, medio, nota); el total y un PDF con enlace de descarga. estados: por defecto [\"entregado\"] (podés pedir cerrado, produccion, planificacion… o \"todos\"). desde/hasta (AAAA-MM-DD) filtran los cobros; solo_con_saldo: solo los que deben; subcliente: solo los de esa marca dentro del cliente (ej. PEPSI dentro de STRATIVA). Usá ESTO en vez de armar el estado de cuenta a mano.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string", description: "Id del cliente (o pasá cliente)." },
                    cliente: { type: "string", maxLength: 120, description: "Nombre (o parte) del cliente, si no tenés cid." },
                    estados: { type: "array", items: { type: "string" }, description: "Estados del proyecto: entregado (por defecto), cerrado, produccion, planificacion, cotizacion… o [\"todos\"]." },
                    desde: { type: "string" }, hasta: { type: "string" },
                    espacio: { type: "string", enum: ["rubik", "sociedad"] },
                    subcliente: { type: "string", description: "Opcional: solo los proyectos de ese subcliente (marca), ej. PEPSI." },
                    solo_con_saldo: { type: "boolean" }, sin_pdf: { type: "boolean" },
                } },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const ESP = require("../sociedad/espacio");
                const SUB = require("../proyectos/subcliente");
                const FECHA = /^\d{4}-\d{2}-\d{2}$/;
                if (e.desde && !FECHA.test(e.desde)) falla("desde: AAAA-MM-DD");
                if (e.hasta && !FECHA.test(e.hasta)) falla("hasta: AAAA-MM-DD");
                const al = acotar(almacen, RUTAS);
                const clientes = (await al.leer("clientes")) || {};
                let cid = e.cid && clientes[e.cid] ? e.cid : null;
                if (!cid) {
                    const t = String(e.cliente || e.cid || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
                    if (!t) falla("Decí de qué cliente (cid o cliente).");
                    const sa = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
                    const cand = Object.entries(clientes).filter(([, c]) => c && sa(c.nombre).includes(t));
                    const exacto = cand.filter(([, c]) => sa(c.nombre) === t);
                    const uno = exacto.length === 1 ? exacto : cand;
                    if (uno.length !== 1) falla(uno.length ? `Hay ${uno.length} clientes que coinciden: ${uno.slice(0, 8).map(([k, c]) => `${c.nombre} (${k})`).join(", ")}. Pasá el cid.` : `No encontré el cliente "${e.cliente || e.cid}".`);
                    cid = uno[0][0];
                }
                const cli = clientes[cid];
                const estados = Array.isArray(e.estados) && e.estados.length ? e.estados.map(String) : ["entregado"];
                const todos = estados.includes("todos");
                const enRango = (f) => (!e.desde || String(f || "") >= e.desde) && (!e.hasta || String(f || "").slice(0, 10) <= e.hasta);
                const ps = (await al.leer(`proyectos/${cid}`)) || {};
                const medios = {};
                const proyectos = [], cobros = [];
                for (const [pid, p] of filas(ps)) {
                    if (typeof p.nombre !== "string") continue;
                    const estado = typeof p.estado === "string" ? p.estado : "planificacion";
                    if (!todos && !estados.includes(estado)) continue;
                    const espacio = ESP.espacioDe(p, cli);
                    if (e.espacio && espacio !== e.espacio) continue;
                    if (!SUB.esDelSubcliente(p, e.subcliente)) continue;
                    const v = F.venta(p);
                    const pags = filas(p.pagos);
                    const cobrado = r2(pags.reduce((s, [, x]) => s + num(x.monto), 0));
                    const saldo = r2(v.final - cobrado);
                    if (e.solo_con_saldo && !(saldo > TOL)) continue;
                    for (const [k, x] of pags) {
                        if (!enRango(x.fecha)) continue;
                        if (x.cobro_id && ID.test(String(x.cobro_id)) && !(x.cobro_id in medios)) medios[x.cobro_id] = await al.leer(`cobros/${x.cobro_id}/medio`).catch(() => null);
                        cobros.push({ fecha: String(x.fecha || "").slice(0, 10) || null, proyecto: p.nombre, pid, monto: r2(x.monto),
                            medio: x.medio || (x.cobro_id ? medios[x.cobro_id] : null) || null, nota: x.nota || null, factura: x.factura || null });
                    }
                    proyectos.push({ pid, proyecto: p.nombre, subcliente: SUB.subclienteDe(p) || undefined, estado, espacio, archivado: p.archivado === true || undefined, venta: v.final,
                        de_donde: v.monto_cierre ? "monto de cierre" : `presupuesto ${v.impuestos > 0 ? "con" : "sin"} impuestos`, extras: v.extras_cliente || undefined,
                        cobrado, saldo });
                }
                proyectos.sort((a, b) => b.saldo - a.saldo || a.proyecto.localeCompare(b.proyecto, "es"));
                cobros.sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));
                const tot = (k) => r2(proyectos.reduce((s, x) => s + (Number(x[k]) || 0), 0));
                const salida = { cliente: cli.nombre || cid, cid, subcliente: e.subcliente ? String(e.subcliente).toUpperCase() : undefined, estados: todos ? "todos" : estados,
                    totales: { proyectos: proyectos.length, venta: tot("venta"), cobrado: tot("cobrado"), saldo: tot("saldo") },
                    proyectos, cobros, filtros: e.desde || e.hasta || e.espacio || e.solo_con_saldo || e.subcliente ? { desde: e.desde, hasta: e.hasta, espacio: e.espacio, subcliente: e.subcliente, solo_con_saldo: e.solo_con_saldo } : undefined,
                    nota: "Misma fórmula que Tesorería → Cobros: venta = monto de cierre o presupuesto (versión de trabajo) con descuento e impuestos + extras aprobados; cobrado = pagos del proyecto." };
                if (!proyectos.length) salida.aviso = `No hay proyectos de ${cli.nombre || cid}${e.subcliente ? ` (${e.subcliente})` : ""} en estado ${todos ? "alguno" : estados.join(", ")}${e.solo_con_saldo ? " con saldo" : ""}.`;
                if (e.sin_pdf === true || !proyectos.length) return salida;
                // PDF
                const crypto = require("crypto");
                const { jsPDF } = require("jspdf"); require("jspdf-autotable").applyPlugin(jsPDF);
                const doc = new jsPDF();
                const fBs = (n) => (Number(n) || 0).toLocaleString("es-BO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                const hoy = new Date(almacen.ahora() - 4 * 3600 * 1000).toISOString().slice(0, 10);
                doc.setFontSize(16); doc.setFont(undefined, "bold"); doc.text("ESTADO DE CUENTA", 14, 18);
                doc.setFontSize(10); doc.setFont(undefined, "normal");
                doc.text(`Cliente: ${String(salida.cliente).toUpperCase()}${salida.subcliente ? ` · ${salida.subcliente}` : ""}`, 14, 26);
                doc.text(`Proyectos: ${todos ? "todos" : estados.join(", ")}${e.solo_con_saldo ? " · solo con saldo" : ""}`, 14, 31);
                doc.text(`Fecha: ${hoy.split("-").reverse().join("/")}`, doc.internal.pageSize.getWidth() - 14, 26, { align: "right" });
                doc.autoTable({ startY: 37, head: [["Proyecto", "Estado", "Venta (Bs)", "Cobrado (Bs)", "Saldo (Bs)"]], styles: { fontSize: 8.5 },
                    columnStyles: { 2: { halign: "right" }, 3: { halign: "right" }, 4: { halign: "right" } },
                    body: proyectos.map((x) => [(x.subcliente && !salida.subcliente ? `[${x.subcliente}] ` : "") + x.proyecto + (x.de_donde === "monto de cierre" ? " *" : ""), x.estado, fBs(x.venta), fBs(x.cobrado), fBs(x.saldo)])
                        .concat([[{ content: "TOTAL", styles: { fontStyle: "bold" } }, "", fBs(salida.totales.venta), fBs(salida.totales.cobrado), { content: fBs(salida.totales.saldo), styles: { fontStyle: "bold" } }]]) });
                if (proyectos.some((x) => x.de_donde === "monto de cierre")) { doc.setFontSize(7.5); doc.text("* Monto de cierre negociado.", 14, doc.lastAutoTable.finalY + 5); }
                if (cobros.length) {
                    doc.setFontSize(11); doc.setFont(undefined, "bold"); doc.text("COBROS", 14, doc.lastAutoTable.finalY + 12); doc.setFont(undefined, "normal");
                    doc.autoTable({ startY: doc.lastAutoTable.finalY + 15, head: [["Fecha", "Proyecto", "Nota", "Medio", "Monto (Bs)"]], styles: { fontSize: 8 }, columnStyles: { 4: { halign: "right" } },
                        body: cobros.map((c) => [c.fecha || "", c.proyecto, c.nota || "", c.medio || "", fBs(c.monto)]) });
                }
                const buf = Buffer.from(doc.output("arraybuffer"));
                const slug = String(salida.cliente + (salida.subcliente ? ` ${salida.subcliente}` : "")).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 50) || "cliente";
                const nombre = `estado_cuenta_${slug}_${hoy}.pdf`;
                try {
                    const url = await almacen.subirArchivo(`documentos/clientes/${cid}/${nombre}`, buf, "application/pdf", { token: crypto.randomUUID() });
                    salida.pdf = { nombre, url, paginas: doc.getNumberOfPages(), bytes: buf.length };
                } catch (err) { salida.pdf = { error: `no se pudo guardar el PDF: ${String(err && err.message || err).slice(0, 200)}` }; }
                return salida;
            },
        },
    ];
};

module.exports.RUTAS = RUTAS;
module.exports.ARCHIVOS = [/^documentos\/clientes\/[A-Za-z0-9_-]+\/estado_cuenta_[A-Za-z0-9_.-]+\.pdf$/];
