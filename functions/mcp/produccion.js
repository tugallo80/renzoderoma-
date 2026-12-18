/**
 * Cronograma, orden de producción y consolidado por el conector (para el panel del proyecto de la oficina), con los MISMOS
 * datos que las pantallas de la app y siempre sobre la versión de trabajo del presupuesto:
 *   ver_cronograma {cid, pid}               → gantt.html: tareas por ítem (proyectos/{cid}/{pid}/gantt/items/{índice}/subtasks),
 *                                              fechas, responsable, avance, atrasadas
 *   editar_cronograma {cid, pid, operaciones, fechas?} → agregar / editar / borrar tareas y cargar avance (como gantt.html)
 *   ver_orden_produccion {cid, pid}         → produccion.html: ítems con características, medidas, materiales y despiece
 *                                              (prod_apu), responsable, entrega y estado
 *   generar_pdf_orden_produccion {cid, pid, modo?} → el PDF de Producción de la app (functions/documentos → orden)
 *   exportar_consolidado {cid, pid} | {mes} → consolidado del proyecto (como dashboard-proyecto.html: ítems, totales, pagos y
 *                                              saldo) en PDF + Excel, o el balance del mes en Excel, con enlaces de descarga
 */
const crypto = require("crypto");
const V = require("../agente/compartido/versiones.js");
const F = require("../proyectos/finanzas");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (x) => { const n = typeof x === "string" ? parseFloat(x.replace(",", ".")) : Number(x); return isFinite(n) ? n : 0; };
const filas = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, x]) => x && typeof x === "object");
const lista = (x) => (Array.isArray(x) ? x : Object.keys(x || {}).sort((a, b) => Number(a) - Number(b)).map((k) => x[k])).filter(Boolean);
const hoyBo = (ms) => new Date(ms - 4 * 3600 * 1000).toISOString().slice(0, 10);
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const slug = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60) || "proyecto";

/** Archivos que escriben estas herramientas (además de los de documentos). */
const ARCHIVOS = [/^documentos\/[^/]+\/[^/]+\/consolidado_[A-Za-z0-9_.-]+\.(pdf|xlsx)$/, /^documentos\/consolidados\/\d{4}-\d{2}\/[A-Za-z0-9_.-]+\.xlsx$/];

module.exports = function crear({ falla, proyecto, acotar }) {
    const base = (e) => `proyectos/${e.cid}/${e.pid}`;
    const alP = (almacen, e) => acotar(almacen, [new RegExp(`^proyectos/${e.cid}/${e.pid}(/|$)`), /^personal\/[^/]+\/nombre$/, /^clientes\/[^/]+\/nombre$/]);

    /** Ítems de la versión de trabajo, con su índice real en el presupuesto. */
    async function itemsTrabajo(al, e) {
        const pres = (await al.leer(`${base(e)}/presupuesto`)) || {};
        const todas = V.comoLista(pres.items);
        const enV = V.filtroTrabajo(pres);
        const t = V.enTrabajo(pres);
        const out = [];
        todas.forEach((it, i) => { if (it && it.type !== "chapter" && it.desc && enV(i)) out.push({ n: i, it }); });
        return { pres, items: out, version: pres.versiones && t.version ? V.etiqueta(t.version) : undefined };
    }
    const nombreDe = async (al, w) => {
        if (!w) return null;
        if (!ID.test(String(w))) return String(w);
        const n = await al.leer(`personal/${w}/nombre`).catch(() => null);
        return n ? `${n}` : String(w);
    };

    const P = { cid: { type: "string" }, pid: { type: "string" } };
    return [
        {
            def: {
                name: "ver_cronograma",
                title: "Ver el cronograma (Gantt)",
                description: "SOLO LECTURA. El cronograma del proyecto (la pantalla Gantt de la app) sobre la versión de trabajo del presupuesto: por cada ítem (n = índice del presupuesto), sus tareas con id, nombre, inicio, fin, responsable y avance (%); avance de cada ítem y del proyecto, fechas del proyecto, feriados y las tareas ATRASADAS (fin pasado y avance < 100). Para cambiarlo: editar_cronograma.",
                inputSchema: { type: "object", properties: P, required: ["cid", "pid"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const nombre = await proyecto(almacen, e, false);
                const al = alP(almacen, e);
                const [{ items, version }, gantt, conf] = await Promise.all([itemsTrabajo(al, e), al.leer(`${base(e)}/gantt/items`), al.leer(`${base(e)}/gantt_config`)]);
                const hoy = hoyBo(almacen.ahora());
                let suma = 0, cuenta = 0;
                const atrasadas = [];
                const salida = items.map(({ n, it }) => {
                    const subs = filas(((gantt || {})[n] || {}).subtasks).map(([id, t]) => ({ tarea: id, nombre: t.name || "", inicio: t.start || null, fin: t.end || null,
                        responsable: t.worker || null, avance: parseInt(t.progress, 10) || 0, fotos: t.photos ? Object.keys(t.photos).length : undefined }))
                        .sort((a, b) => String(a.inicio || "").localeCompare(String(b.inicio || "")));
                    subs.forEach((t) => { suma += t.avance; cuenta++; if (t.fin && t.fin < hoy && t.avance < 100) atrasadas.push({ item: n, ...t }); });
                    const ini = subs.map((t) => t.inicio).filter(Boolean).sort()[0] || null;
                    const fin = subs.map((t) => t.fin).filter(Boolean).sort().slice(-1)[0] || null;
                    return { n, item: it.desc, inicio: ini, fin, avance: subs.length ? Math.round(subs.reduce((s, t) => s + t.avance, 0) / subs.length) : 0, tareas: subs };
                });
                return { proyecto: nombre, version, fechas: { inicio: (conf && conf.start) || null, fin: (conf && conf.end) || null }, feriados: (conf && conf.feriados) || undefined,
                    avance: cuenta ? Math.round(suma / cuenta) : 0, items: salida, atrasadas: atrasadas.length ? atrasadas : undefined,
                    sin_tareas: salida.filter((x) => !x.tareas.length).map((x) => x.n).length || undefined };
            },
        },
        {
            def: {
                name: "editar_cronograma",
                title: "Editar el cronograma (Gantt)",
                description: "Cambia el cronograma del proyecto igual que la pantalla Gantt de la app: operaciones [{op: \"agregar\", item (n del presupuesto), nombre, inicio, fin, responsable?} | {op: \"editar\", item, tarea (id de ver_cronograma), nombre?, inicio?, fin?, responsable?} | {op: \"avance\", item, tarea, avance (0–100)} | {op: \"borrar\", item, tarea}] y fechas {inicio?, fin?} del proyecto (AAAA-MM-DD). Solo ítems de la versión de trabajo. Lo que diga el dueño o el responsable: no inventes fechas ni avances.",
                inputSchema: { type: "object", properties: Object.assign({}, P, {
                    operaciones: { type: "array", maxItems: 60, items: { type: "object", properties: {
                        op: { type: "string", enum: ["agregar", "editar", "avance", "borrar"] }, item: { type: "integer", minimum: 0 }, tarea: { type: "string" },
                        nombre: { type: "string", maxLength: 120 }, inicio: { type: "string" }, fin: { type: "string" }, responsable: { type: "string", maxLength: 80 },
                        avance: { type: "integer", minimum: 0, maximum: 100 },
                    }, required: ["op", "item"] } },
                    fechas: { type: "object", properties: { inicio: { type: "string" }, fin: { type: "string" } } },
                    registrado_por: { type: "object", properties: { rol: { type: "string" }, nombre: { type: "string" } } },
                }), required: ["cid", "pid"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            },
            async correr(almacen, uid, e) {
                await proyecto(almacen, e, false);
                const al = alP(almacen, e);
                const ops = Array.isArray(e.operaciones) ? e.operaciones : [];
                if (!ops.length && !e.fechas) falla("no hay operaciones ni fechas para cambiar");
                const { items } = await itemsTrabajo(al, e);
                const validos = new Set(items.map((x) => x.n));
                const gantt = (await al.leer(`${base(e)}/gantt/items`)) || {};
                const m = {}, hechas = [], rechazadas = [];
                const quien = { uid, rol: (e.registrado_por && e.registrado_por.rol) || null, nombre: (e.registrado_por && e.registrado_por.nombre) || null, fecha: almacen.ahora() };
                ops.forEach((o, i) => {
                    try {
                        if (!validos.has(o.item)) throw new Error(`el ítem ${o.item} no está en la versión de trabajo (mirá ver_cronograma)`);
                        const ruta = `${base(e)}/gantt/items/${o.item}/subtasks`;
                        const actual = (((gantt[o.item] || {}).subtasks) || {});
                        const f = (x, que) => { if (x == null) return undefined; if (!FECHA.test(String(x))) throw new Error(`${que}: AAAA-MM-DD`); return String(x); };
                        if (o.op === "agregar") {
                            const nombre = String(o.nombre || "").trim().slice(0, 120); if (!nombre) throw new Error("falta el nombre de la tarea");
                            const ini = f(o.inicio, "inicio"), fin = f(o.fin, "fin"); if (!ini || !fin) throw new Error("faltan inicio y fin");
                            if (fin < ini) throw new Error("fin antes del inicio");
                            const k = almacen.nuevaClave();
                            m[`${ruta}/${k}`] = { name: nombre, start: ini, end: fin, worker: String(o.responsable || "").trim().slice(0, 80), progress: 0, editado_por: quien };
                            hechas.push({ n: i + 1, op: "agregar", item: o.item, tarea: k });
                            return;
                        }
                        const t = o.tarea && ID.test(String(o.tarea)) ? actual[o.tarea] : null;
                        if (!t) throw new Error(`no existe la tarea ${o.tarea} en el ítem ${o.item}`);
                        if (o.op === "borrar") { m[`${ruta}/${o.tarea}`] = null; hechas.push({ n: i + 1, op: "borrar", item: o.item, tarea: o.tarea, era: t.name }); return; }
                        if (o.op === "avance") {
                            const a = Number(o.avance); if (!(Number.isInteger(a) && a >= 0 && a <= 100)) throw new Error("avance: entero de 0 a 100");
                            m[`${ruta}/${o.tarea}/progress`] = a; m[`${ruta}/${o.tarea}/editado_por`] = quien;
                            hechas.push({ n: i + 1, op: "avance", item: o.item, tarea: o.tarea, antes: parseInt(t.progress, 10) || 0, despues: a }); return;
                        }
                        const ini = f(o.inicio, "inicio"), fin = f(o.fin, "fin");
                        if ((ini || t.start) && (fin || t.end) && (fin || t.end) < (ini || t.start)) throw new Error("fin antes del inicio");
                        const c = {};
                        if (o.nombre != null) c.name = String(o.nombre).trim().slice(0, 120);
                        if (ini) c.start = ini; if (fin) c.end = fin;
                        if (o.responsable != null) c.worker = String(o.responsable).trim().slice(0, 80);
                        if (!Object.keys(c).length) throw new Error("no hay cambios en la tarea");
                        Object.keys(c).forEach((k) => { m[`${ruta}/${o.tarea}/${k}`] = c[k]; });
                        m[`${ruta}/${o.tarea}/editado_por`] = quien;
                        hechas.push({ n: i + 1, op: "editar", item: o.item, tarea: o.tarea, cambios: c });
                    } catch (err) { rechazadas.push({ n: i + 1, op: o && o.op, motivo: err.message }); }
                });
                if (e.fechas) {
                    const fi = e.fechas.inicio, ff = e.fechas.fin;
                    if (fi != null) { if (!FECHA.test(String(fi))) rechazadas.push({ op: "fechas", motivo: "inicio: AAAA-MM-DD" }); else m[`${base(e)}/gantt_config/start`] = fi; }
                    if (ff != null) { if (!FECHA.test(String(ff))) rechazadas.push({ op: "fechas", motivo: "fin: AAAA-MM-DD" }); else m[`${base(e)}/gantt_config/end`] = ff; }
                }
                if (Object.keys(m).length) await al.actualizarVarios(m);
                return { ok: !!Object.keys(m).length, hechas, rechazadas: rechazadas.length ? rechazadas : undefined, siguiente: "ver_cronograma para revisar" };
            },
        },
        {
            def: {
                name: "ver_orden_produccion",
                title: "Ver la orden de producción",
                description: "SOLO LECTURA. La orden de producción del proyecto (la pantalla Producción de la app) sobre la versión de trabajo: cada ítem (n) con cantidad, características, medidas, materiales del presupuesto, el despiece/APU de producción (prod_apu: materiales con medidas y corte, mano de obra), responsable, fecha de entrega y estado de producción y de impresión. Para el PDF: generar_pdf_orden_produccion.",
                inputSchema: { type: "object", properties: P, required: ["cid", "pid"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const nombre = await proyecto(almacen, e, false);
                const al = alP(almacen, e);
                const { items, version } = await itemsTrabajo(al, e);
                const out = [];
                for (const { n, it } of items) {
                    const pa = it.prod_apu || {};
                    out.push({ n, item: it.desc, cant: it.cant, und: it.und || null, activo: it.activo === false ? false : undefined,
                        caracteristicas: it.feat || undefined, medidas: it.measures || undefined,
                        materiales_presupuesto: lista(it.apu && it.apu.mat).map((f) => ({ d: f.d, q: f.q, u: f.u })),
                        despiece: lista(pa.mat).length || lista(pa.mo).length ? { materiales: lista(pa.mat).map((f) => ({ d: f.d, q: f.q, u: f.u, medidas: f.measures || undefined, corte: f.corte_url || undefined })),
                            mano_obra: lista(pa.mo).map((f) => ({ d: f.d, q: f.q, u: f.u })) } : undefined,
                        produccion: { responsable: await nombreDe(al, it.prod_resp), entrega: it.prod_entrega || null, estado: it.prod_status || null },
                        impresion: it.print_resp || it.print_entrega || it.print_status ? { responsable: await nombreDe(al, it.print_resp), entrega: it.print_entrega || null, estado: it.print_status || null } : undefined,
                        imagen: it.img || undefined });
                }
                return { proyecto: nombre, version, items: out };
            },
        },
        {
            def: {
                name: "generar_pdf_orden_produccion",
                title: "PDF de la orden de producción",
                description: "Genera el PDF de Producción con el MISMO formato que la app (versión de trabajo) y devuelve el enlace https de descarga y el nombre. modo: produccion (por defecto), impresion, impresion_con_imagen o completa.",
                inputSchema: { type: "object", properties: Object.assign({}, P, { modo: { type: "string", enum: ["produccion", "impresion", "impresion_con_imagen", "completa"] } }), required: ["cid", "pid"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            },
            async correr(almacen, uid, e) {
                await proyecto(almacen, e, false);
                const D = require("../documentos");
                let r;
                try { r = await D.TIPOS.orden(acotar(almacen, D.RUTAS), { cid: e.cid, pid: e.pid, modo: e.modo }); }
                catch (err) { if (err && err.status) falla(err.message); falla(`no se pudo armar el PDF: ${String(err && err.message || err).slice(0, 200)}`); }
                const buf = Buffer.from(r.doc.output("arraybuffer"));
                const ruta = `documentos/${e.cid}/${e.pid}/${slug(r.nombre.replace(/\.pdf$/i, ""))}.pdf`;
                let url;
                try { url = await almacen.subirArchivo(ruta, buf, "application/pdf", { token: crypto.randomUUID() }); }
                catch (err) { falla(`el PDF "${r.nombre}" se armó pero no se pudo guardar (${ruta}): ${String(err && err.message || err).slice(0, 200)}`); }
                return { ok: true, nombre: r.nombre, url, bytes: buf.length, paginas: r.doc.getNumberOfPages(), modo: e.modo || "produccion" };
            },
        },
        {
            def: {
                name: "exportar_consolidado",
                title: "Exportar el consolidado",
                description: "Con {cid, pid}: el CONSOLIDADO del proyecto (como el botón \"Consolidado PDF\" del panel del proyecto): ítems de la versión de trabajo, subtotal, descuento, impuestos, total (o monto negociado), pagos registrados y saldo, en PDF y Excel. Con {mes: AAAA-MM}: el balance del mes (ingresos, egresos por tipo, resultado, IVA) en Excel. Devuelve enlaces https de descarga. No cambia datos.",
                inputSchema: { type: "object", properties: Object.assign({}, P, { mes: { type: "string", description: "AAAA-MM (en vez de cid/pid)." } }) },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            },
            async correr(almacen, uid, e) {
                const ExcelJS = require("exceljs");
                const ahora = almacen.ahora();
                if (e.mes) {
                    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(e.mes))) falla("mes: AAAA-MM");
                    const C = require("../compras/api");
                    const r = await C.atender(acotar(almacen, C.RUTAS), { accion: "balance_mensual", mes: e.mes }, { rol: "dueño", via: "agente" });
                    if (r.status !== 200) falla((r.cuerpo && r.cuerpo.error) || "no se pudo armar el balance");
                    const b = r.cuerpo;
                    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet("Balance " + e.mes);
                    ws.columns = [{ header: "Concepto", key: "c", width: 42 }, { header: "Bs", key: "v", width: 16 }];
                    [["INGRESOS", b.ingresos.total], ["  Facturado", b.ingresos.facturado], ["  Débito fiscal IVA 13%", b.ingresos.debito_fiscal_iva_13],
                        ["EGRESOS", b.egresos.total], ["  Compras", b.egresos.compras], ["    de proyectos", b.egresos.compras_de_proyectos], ["    funcionamiento", b.egresos.funcionamiento.total],
                        ["    sin clasificar", b.egresos.compras_sin_clasificar], ["  Pagos a contratistas", b.egresos.pagos_contratistas], ["  Pagos de cancheos", b.egresos.pagos_cancheos],
                        ["RESULTADO", b.resultado], ["Crédito fiscal IVA 13%", b.impuestos.credito_fiscal_iva_13]].forEach(([c, v]) => ws.addRow({ c, v: r2(v) }));
                    ws.getColumn(2).numFmt = "#,##0.00"; ws.addRow({}); ws.addRow({ c: b.nota });
                    const nombre = `consolidado_${e.mes}.xlsx`;
                    const url = await almacen.subirArchivo(`documentos/consolidados/${e.mes}/${nombre}`, Buffer.from(await wb.xlsx.writeBuffer()), XLSX, { token: crypto.randomUUID() });
                    return { ok: true, mes: e.mes, excel: { nombre, url }, resumen: { ingresos: b.ingresos.total, egresos: b.egresos.total, resultado: b.resultado } };
                }
                if (!e.cid || !e.pid) falla("pasá {cid, pid} (consolidado del proyecto) o {mes} (balance del mes)");
                const nombreP = await proyecto(almacen, e, false);
                const al = acotar(almacen, F.RUTAS.concat([/^clientes\/[^/]+\/nombre$/]));
                const [f, pres, pagos, cliente] = await Promise.all([F.calcular(al, e.cid, e.pid), al.leer(`${base(e)}/presupuesto`), al.leer(`${base(e)}/pagos`), al.leer(`clientes/${e.cid}/nombre`).catch(() => null)]);
                const t = pres && pres.items ? V.enTrabajo(pres) : { filas: [] };
                const its = t.filas.map((x) => x.item).filter((it) => it && it.type !== "chapter" && it.activo !== false)
                    .map((it) => ({ desc: it.desc, und: it.und || "", cant: num(it.cant), total: r2(num(it.cant) * num(it.pu)) }));
                const ps = filas(pagos).map(([, p]) => ({ fecha: String(p.fecha || "").slice(0, 10), nota: p.nota || "", monto: r2(p.monto) })).sort((a, b) => a.fecha.localeCompare(b.fecha));
                const v = f.venta, fecha = hoyBo(ahora);
                const fBs = (n) => (Number(n) || 0).toLocaleString("es-BO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                // PDF
                const { jsPDF } = require("jspdf"); require("jspdf-autotable").applyPlugin(jsPDF);
                const doc = new jsPDF(); const W = doc.internal.pageSize.getWidth();
                doc.setFontSize(18); doc.setFont(undefined, "bold"); doc.text("CONSOLIDADO", 14, 20);
                doc.setFontSize(10); doc.setFont(undefined, "normal");
                doc.text(`Cliente: ${String(cliente || e.cid).toUpperCase()}`, 14, 29); doc.text(`Proyecto: ${String(nombreP).toUpperCase()}`, 14, 34.5);
                doc.text(`Fecha: ${fecha.split("-").reverse().join("/")}${v.version ? `   ·   Versión: ${v.version.nombre}` : ""}`, 14, 40);
                doc.autoTable({ startY: 46, head: [["Descripción", "Und", "Cant", "Total (Bs)"]], styles: { fontSize: 8.5 }, columnStyles: { 2: { halign: "right" }, 3: { halign: "right" } },
                    body: its.map((x) => [x.desc, x.und, String(x.cant), fBs(x.total)]) });
                const tot = [["Subtotal", v.subtotal]].concat(v.descuento ? [["Descuento", -v.descuento]] : [], v.impuestos ? [["IVA 13% + IT 3%", v.impuestos]] : [],
                    v.extras_cliente ? [["Extras aprobados", v.extras_cliente]] : [], [[v.monto_cierre ? "NEGOCIADO" : "TOTAL", v.final]]);
                doc.autoTable({ startY: doc.lastAutoTable.finalY + 4, body: tot.map(([c, n]) => [c, fBs(n) + " Bs"]), theme: "plain", styles: { fontSize: 9 }, margin: { left: W - 90 }, columnStyles: { 1: { halign: "right" } } });
                doc.setFontSize(11); doc.setFont(undefined, "bold"); doc.text("PAGOS REGISTRADOS", 14, doc.lastAutoTable.finalY + 10); doc.setFont(undefined, "normal");
                doc.autoTable({ startY: doc.lastAutoTable.finalY + 13, head: [["Fecha", "Nota", "Monto (Bs)"]], styles: { fontSize: 8.5 }, columnStyles: { 2: { halign: "right" } },
                    body: ps.map((p) => [p.fecha, p.nota, fBs(p.monto)]).concat([["", "Total pagado", fBs(f.cobrado.pagos_proyecto)], ["", f.saldo_por_cobrar <= 0 ? "CANCELADO" : "SALDO A PAGAR", fBs(Math.abs(f.saldo_por_cobrar))]]) });
                const pdf = Buffer.from(doc.output("arraybuffer"));
                // Excel
                const wb = new ExcelJS.Workbook();
                const h1 = wb.addWorksheet("Ítems"); h1.columns = [{ header: "Descripción", key: "desc", width: 50 }, { header: "Und", key: "und", width: 8 }, { header: "Cant", key: "cant", width: 8 }, { header: "Total (Bs)", key: "total", width: 14 }];
                its.forEach((x) => h1.addRow(x)); h1.addRow({}); tot.forEach(([c, n]) => h1.addRow({ desc: c, total: r2(n) }));
                const h2 = wb.addWorksheet("Pagos"); h2.columns = [{ header: "Fecha", key: "fecha", width: 12 }, { header: "Nota", key: "nota", width: 40 }, { header: "Monto (Bs)", key: "monto", width: 14 }];
                ps.forEach((p) => h2.addRow(p)); h2.addRow({}); h2.addRow({ nota: "Total pagado", monto: f.cobrado.pagos_proyecto }); h2.addRow({ nota: "Saldo a pagar", monto: f.saldo_por_cobrar });
                const xlsx = Buffer.from(await wb.xlsx.writeBuffer());
                const s = `consolidado_${slug(nombreP)}_${fecha}`;
                const tok = () => ({ token: crypto.randomUUID() });
                const [uPdf, uXls] = await Promise.all([almacen.subirArchivo(`documentos/${e.cid}/${e.pid}/${s}.pdf`, pdf, "application/pdf", tok()), almacen.subirArchivo(`documentos/${e.cid}/${e.pid}/${s}.xlsx`, xlsx, XLSX, tok())]);
                return { ok: true, proyecto: nombreP, pdf: { nombre: `${s}.pdf`, url: uPdf }, excel: { nombre: `${s}.xlsx`, url: uXls },
                    resumen: { total: v.final, pagado: f.cobrado.pagos_proyecto, saldo: f.saldo_por_cobrar } };
            },
        },
    ];
};

module.exports.ARCHIVOS = ARCHIVOS;
