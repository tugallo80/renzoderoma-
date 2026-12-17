/**
 * Rendición de cuentas e informe final de un proyecto (SOLO LECTURA sobre los datos), para un proyecto de Rubik o de la
 * Sociedad Rubik × Strativa. La plata sale de la MISMA fórmula que el panel y Tesorería (functions/proyectos/finanzas.js);
 * acá se agrega el DETALLE de cada gasto con su comprobante y lo que falta rendir.
 *   rendicion_proyecto { cid, pid }      → tabla: presupuesto (versión de trabajo) vs costo real, cobros, gastos con su
 *                                          comprobante (factura/recibo, nro, proveedor, fecha, crédito fiscal), mano de obra
 *                                          y FALTANTES (gastos sin comprobante, contratistas con saldo, caja chica por aprobar…)
 *   informe_final_proyecto { cid, pid }  → el mismo informe en PDF (enlace de descarga): resumen, presupuesto vs real,
 *                                          margen, gastos con enlace a cada comprobante, cobros y saldo.
 */
const crypto = require("crypto");
const F = require("../proyectos/finanzas");
const V = require("../agente/compartido/versiones.js");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (x) => { const n = typeof x === "string" ? parseFloat(x.replace(",", ".")) : Number(x); return isFinite(n) ? n : 0; };
const filas = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, x]) => x && typeof x === "object");
const norm = (t) => String(t || "").trim().toLowerCase();
const dia = (f) => (f ? String(f).slice(0, 10) : null);
const url = (c) => (c && typeof c === "object" ? c.url || null : (typeof c === "string" && /^https:\/\//.test(c) ? c : null));

/** Lo que leen estas herramientas (además del cerco del conector) y el PDF que escribe. */
const RUTAS = F.RUTAS.concat([/^compras\/[A-Za-z0-9_-]+$/, /^clientes\/[^/]+\/(nombre|espacio)$/, /^personal\/[^/]+\/nombre$/]);
const ARCHIVOS = [/^documentos\/[^/]+\/[^/]+\/informe_final_[A-Za-z0-9_.-]+\.pdf$/];

/** Arma la rendición completa de un proyecto. */
async function rendicion(al, cid, pid) {
    if (!ID.test(String(cid || "")) || !ID.test(String(pid || ""))) throw Object.assign(new Error("Proyecto inválido."), { status: 400 });
    const f = await F.calcular(al, cid, pid);
    const base = `proyectos/${cid}/${pid}`;
    const leer = (r) => al.leer(r).catch(() => null);
    const [pres, hist, lics, pagos, cajas, sups, cliente] = await Promise.all([leer(`${base}/presupuesto`), leer(`${base}/historial_compras`), leer(`${base}/licitaciones`),
        leer(`${base}/pagos`), leer("caja_chica"), leer("supervisores"), leer(`clientes/${cid}/nombre`)]);
    const nombreN = norm(f.proyecto.nombre);

    // ---- presupuesto de la versión de trabajo: venta y costo presupuestado (pu sin la utilidad de cada ítem)
    let costoPres = 0;
    if (pres && pres.items) {
        const t = V.enTrabajo(pres);
        t.filas.map((x) => x.item).filter((it) => it && it.type !== "chapter" && it.activo !== false).forEach((it) => {
            const util = it.apu && it.apu.util != null ? num(it.apu.util) : 0;
            costoPres += num(it.cant) * num(it.pu) / (1 + util / 100);
        });
    }

    // ---- gastos con su comprobante
    const gastos = [];
    for (const [hid, c] of filas(hist)) {
        if (c.anulada || c.estado === "anulada") continue;
        const comp = c.compra_id && ID.test(String(c.compra_id)) ? await leer(`compras/${c.compra_id}`) : null;
        if (comp && comp.estado === "anulada") continue;
        const fac = comp && comp.factura;
        gastos.push({ tipo: "compra", id: c.compra_id || hid, fecha: dia(c.fecha), proveedor: c.proveedor || (comp && comp.proveedor_nombre) || null,
            detalle: c.nota || (comp && comp.nota) || null, monto: r2(c.total),
            documento: fac ? "factura" : "recibo", nro: fac ? fac.nro || null : null, nit: fac ? fac.nit || null : null, credito_fiscal: !!fac,
            medio: (comp && comp.pagado_con && comp.pagado_con.medio) || null, comprobante: url(c.comprobante) || url(comp && comp.comprobante) });
    }
    filas(cajas).forEach(([wid, w]) => filas(w && w.gastos).forEach(([gid, g]) => {
        const del = g.pid ? g.pid === pid : norm(g.proyecto) === nombreN;
        if (!del || g.compra_id || ["pendiente", "rechazado", "anulado"].includes(g.estado)) return;   // con compra_id ya está como compra
        gastos.push({ tipo: "caja_chica", id: gid, fecha: dia(g.fecha), proveedor: g.proveedor || (g.factura && g.factura.razon_social) || null, detalle: g.concepto || null,
            monto: r2(g.monto_total || g.monto), documento: g.factura ? "factura" : "recibo", nro: g.factura ? g.factura.nro || null : null, nit: g.factura ? g.factura.nit || null : null,
            credito_fiscal: !!g.factura, quien: w.nombre || wid, comprobante: url(g.comprobante) || (Array.isArray(g.fotos) ? url(g.fotos[0]) : null) });
    }));
    filas(sups).forEach(([sid, s]) => {
        const p = s && s.proyectos && s.proyectos[pid];
        if (!p) return;
        filas(p.gastos).forEach(([gid, g]) => gastos.push({ tipo: "supervisor", id: gid, fecha: dia(g.fecha), proveedor: null, detalle: g.concepto || g.descripcion || null,
            monto: r2(g.monto), documento: g.comprobante || g.foto ? "recibo" : null, credito_fiscal: false, quien: s.nombre || sid, comprobante: url(g.comprobante) || url(g.foto) }));
    });
    gastos.sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));

    // ---- mano de obra: contratos y pagos a trabajadores
    const manoObra = [];
    filas(lics).forEach(([lid, l]) => {
        const ps = filas(l.pagos).map(([k, p]) => ({ id: k, fecha: dia(p.fecha), monto: r2(p.monto), concepto: p.concepto || p.nota || null, comprobante: url(p.comprobante) }));
        const c = f.contratistas.find((x) => x.lid === lid);
        if (!c && !ps.length) return;
        manoObra.push({ lid, trabajador: l.worker_name || l.worker_id || null, estado: l.estado || null, contrato: c ? c.contrato : 0, extras: c ? c.extras : 0,
            pagado: r2(ps.reduce((s, p) => s + p.monto, 0)), saldo: c ? c.saldo : 0, pagos: ps });
    });

    // ---- cobros
    const cobros = filas(pagos).map(([k, p]) => ({ id: k, fecha: dia(p.fecha), monto: r2(p.monto), nota: p.nota || null, factura: p.factura || null }))
        .sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));

    // ---- faltantes
    const faltantes = [];
    gastos.filter((g) => !g.comprobante).forEach((g) => faltantes.push({ que: "gasto sin comprobante", detalle: `${g.fecha || "s/f"} · ${g.proveedor || g.quien || g.tipo} · Bs ${g.monto}`, id: g.id, tipo: g.tipo }));
    manoObra.forEach((m) => m.pagos.filter((p) => !p.comprobante).forEach((p) => faltantes.push({ que: "pago a trabajador sin comprobante", detalle: `${p.fecha || "s/f"} · ${m.trabajador} · Bs ${p.monto}`, id: p.id, lid: m.lid })));
    manoObra.filter((m) => m.saldo > 0.01).forEach((m) => faltantes.push({ que: "contrato con saldo por pagar (o pago sin registrar)", detalle: `${m.trabajador} · contrato ${r2(m.contrato + m.extras)} · pagado ${m.pagado} · saldo ${m.saldo}`, lid: m.lid }));
    if (f.gasto.caja_chica_pendiente > 0) faltantes.push({ que: "gastos de caja chica por aprobar", detalle: `Bs ${f.gasto.caja_chica_pendiente}` });
    if (f.saldo_por_cobrar > 0.01) faltantes.push({ que: "saldo por cobrar al cliente", detalle: `Bs ${f.saldo_por_cobrar}` });

    const venta = f.venta.final;
    const costoReal = f.gasto.esperado;
    const sumaG = (t) => r2(gastos.filter((g) => g.tipo === t).reduce((s, g) => s + g.monto, 0));
    return {
        proyecto: f.proyecto.nombre, cliente: cliente || cid, espacio: f.proyecto.espacio, cid, pid, version: f.venta.version || undefined,
        presupuesto: { venta, presupuesto_sin_extras: f.venta.presupuesto, monto_cierre: f.venta.monto_cierre || undefined, extras: f.venta.extras_cliente || undefined,
            costo_presupuestado: r2(costoPres), margen_presupuestado: r2(venta - costoPres) },
        real: {
            compras: f.gasto.compras, compras_adicionales: f.gasto.compras_adicionales || undefined, caja_chica: f.gasto.caja_chica, supervisores: r2(f.gasto.supervisores_gastos + f.gasto.supervisores_extras),
            mano_obra_contratada: r2(f.gasto.mano_obra_contratada + f.gasto.mano_obra_extras), mano_obra_pagada: f.gasto.mano_obra_pagada,
            costo_total: costoReal, costo_pagado: f.gasto.con_pagado,
            margen: r2(venta - costoReal), margen_pct: venta > 0 ? r2((venta - costoReal) / venta * 100) : null,
            diferencia_vs_presupuestado: r2(costoReal - costoPres),
            control: { compras_detalladas: sumaG("compra"), caja_chica_detallada: sumaG("caja_chica") },
        },
        cobros: { cobrado: f.cobrado.pagos_proyecto, saldo_por_cobrar: f.saldo_por_cobrar, facturado_tesoreria: f.cobrado.facturado_tesoreria || undefined, detalle: cobros },
        gastos, mano_obra: manoObra, faltantes,
        sociedad: f.proyecto.espacio === "sociedad" ? { utilidad_a_repartir: r2(venta - costoReal), nota: "El reparto entre socios y la forma legal/facturación todavía no están definidos en la app: se muestra la utilidad a repartir." } : undefined,
    };
}

// ------------------------------------------------------------------ PDF
const fBs = (n) => (Number(n) || 0).toLocaleString("es-BO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function pdfInforme(R, fecha) {
    const { jsPDF } = require("jspdf");
    require("jspdf-autotable").applyPlugin(jsPDF);
    const doc = new jsPDF();
    const ancho = doc.internal.pageSize.getWidth();
    doc.setFontSize(16); doc.setFont(undefined, "bold"); doc.text("INFORME FINAL DEL PROYECTO", 14, 18);
    doc.setFontSize(10); doc.setFont(undefined, "normal");
    doc.text(`Proyecto: ${R.proyecto}`, 14, 26); doc.text(`Cliente: ${R.cliente}`, 14, 31);
    doc.text(`Espacio: ${R.espacio === "sociedad" ? "Sociedad Rubik × Strativa" : "Rubik"}${R.version ? ` · Versión: ${R.version.nombre}` : ""}`, 14, 36);
    doc.text(`Fecha: ${fecha}`, ancho - 14, 26, { align: "right" });
    const P = R.presupuesto, Re = R.real, C = R.cobros;
    doc.autoTable({ startY: 42, head: [["Resumen", "Bs"]], theme: "grid", styles: { fontSize: 9 }, columnStyles: { 1: { halign: "right" } },
        body: [
            ["Venta (total a cobrar)", fBs(P.venta)], ["Costo presupuestado (sin utilidad)", fBs(P.costo_presupuestado)], ["Margen presupuestado", fBs(P.margen_presupuestado)],
            ["Compras", fBs(Re.compras)], ["Caja chica", fBs(Re.caja_chica)], ["Gastos de supervisores", fBs(Re.supervisores)],
            ["Mano de obra (contratada)", fBs(Re.mano_obra_contratada)], ["Mano de obra (pagada)", fBs(Re.mano_obra_pagada)],
            ["COSTO REAL", fBs(Re.costo_total)], ["Diferencia vs. presupuestado", fBs(Re.diferencia_vs_presupuestado)],
            ["MARGEN REAL", `${fBs(Re.margen)}${Re.margen_pct != null ? ` (${Re.margen_pct} %)` : ""}`],
            ["Cobrado", fBs(C.cobrado)], ["SALDO POR COBRAR", fBs(C.saldo_por_cobrar)],
        ].concat(R.sociedad ? [["Utilidad a repartir (sociedad)", fBs(R.sociedad.utilidad_a_repartir)]] : []) });
    const conLink = (data, lista) => {
        if (data.section === "body" && data.column.index === data.table.columns.length - 1) {
            const g = lista[data.row.index];
            if (g && g.comprobante) { doc.setTextColor(0, 0, 200); doc.textWithLink("Ver", data.cell.x + 2, data.cell.y + data.cell.height / 2 + 1, { url: g.comprobante }); doc.setTextColor(0, 0, 0); }
        }
    };
    doc.setFontSize(12); doc.setFont(undefined, "bold"); doc.text("Gastos", 14, doc.lastAutoTable.finalY + 10); doc.setFont(undefined, "normal");
    const G = R.gastos;
    doc.autoTable({ startY: doc.lastAutoTable.finalY + 13, head: [["Fecha", "Tipo", "Proveedor / quién", "Detalle", "Doc.", "Nro", "Bs", "Comp."]], theme: "striped", styles: { fontSize: 7.5 },
        columnStyles: { 6: { halign: "right" } },
        body: G.map((g) => [g.fecha || "", g.tipo.replace("_", " "), g.proveedor || g.quien || "", String(g.detalle || "").slice(0, 60), g.documento || "—", g.nro || "", fBs(g.monto), g.comprobante ? "" : "FALTA"]),
        didDrawCell: (d) => conLink(d, G) });
    if (R.mano_obra.length) {
        doc.setFontSize(12); doc.setFont(undefined, "bold"); doc.text("Mano de obra", 14, doc.lastAutoTable.finalY + 10); doc.setFont(undefined, "normal");
        doc.autoTable({ startY: doc.lastAutoTable.finalY + 13, head: [["Trabajador", "Estado", "Contrato + extras", "Pagado", "Saldo"]], theme: "striped", styles: { fontSize: 8 },
            columnStyles: { 2: { halign: "right" }, 3: { halign: "right" }, 4: { halign: "right" } },
            body: R.mano_obra.map((m) => [m.trabajador || "", m.estado || "", fBs(m.contrato + m.extras), fBs(m.pagado), fBs(m.saldo)]) });
    }
    doc.setFontSize(12); doc.setFont(undefined, "bold"); doc.text("Cobros", 14, doc.lastAutoTable.finalY + 10); doc.setFont(undefined, "normal");
    doc.autoTable({ startY: doc.lastAutoTable.finalY + 13, head: [["Fecha", "Nota", "Factura", "Bs"]], theme: "striped", styles: { fontSize: 8 }, columnStyles: { 3: { halign: "right" } },
        body: C.detalle.map((c) => [c.fecha || "", c.nota || "", c.factura || "", fBs(c.monto)]).concat([["", "SALDO POR COBRAR", "", fBs(C.saldo_por_cobrar)]]) });
    if (R.faltantes.length) {
        doc.setFontSize(12); doc.setFont(undefined, "bold"); doc.text("Pendientes de rendir", 14, doc.lastAutoTable.finalY + 10); doc.setFont(undefined, "normal");
        doc.autoTable({ startY: doc.lastAutoTable.finalY + 13, head: [["Qué", "Detalle"]], theme: "plain", styles: { fontSize: 8 }, body: R.faltantes.map((x) => [x.que, x.detalle]) });
    }
    if (R.sociedad) { doc.setFontSize(8); doc.text(R.sociedad.nota, 14, Math.min(doc.lastAutoTable.finalY + 10, doc.internal.pageSize.getHeight() - 12)); }
    return doc;
}

module.exports = function crear({ falla, acotar }) {
    const correr = async (almacen, e) => {
        try { return await rendicion(acotar(almacen, RUTAS), e.cid, e.pid); }
        catch (err) { if (err && err.status) falla(String(err.message).replace(/\.$/, "").toLowerCase()); throw err; }
    };
    const P = { cid: { type: "string", description: "Id del cliente." }, pid: { type: "string", description: "Id del proyecto." } };
    return [
        {
            def: {
                name: "rendicion_proyecto",
                title: "Rendición de cuentas de un proyecto",
                description: "SOLO LECTURA. Rendición de cuentas de un proyecto (de Rubik o de la sociedad): presupuesto de la versión de trabajo (venta, costo presupuestado sin utilidad, margen) contra el COSTO REAL (compras, caja chica, gastos de supervisores y mano de obra contratada y pagada), margen real, cobros y saldo, la lista de cada gasto con su comprobante (factura o recibo, nro, NIT, proveedor, fecha, crédito fiscal, enlace) y los FALTANTES: gastos o pagos sin comprobante, contratos con saldo por pagar, caja chica por aprobar y saldo por cobrar. Misma fórmula que el panel del proyecto y Tesorería. Para el PDF: informe_final_proyecto.",
                inputSchema: { type: "object", properties: P, required: ["cid", "pid"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) { return correr(almacen, e); },
        },
        {
            def: {
                name: "informe_final_proyecto",
                title: "Informe final del proyecto (PDF)",
                description: "Genera el INFORME FINAL de un proyecto en PDF (resumen, presupuesto vs real, margen, gastos con enlace a cada comprobante, mano de obra, cobros, saldo y lo que falta rendir) con los mismos números que rendicion_proyecto, y devuelve el enlace https de descarga y el nombre del archivo. No cambia datos del proyecto (solo guarda el PDF). En un proyecto de la sociedad muestra la utilidad a repartir (el reparto entre socios todavía no está definido en la app).",
                inputSchema: { type: "object", properties: P, required: ["cid", "pid"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            },
            async correr(almacen, uid, e) {
                const R = await correr(almacen, e);
                const ahora = almacen.ahora();
                const fecha = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
                const doc = pdfInforme(R, fecha.split("-").reverse().join("/"));
                const buf = Buffer.from(doc.output("arraybuffer"));
                const slug = String(R.proyecto).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60) || "proyecto";
                const nombre = `informe_final_${slug}_${fecha}.pdf`;
                const enlace = await almacen.subirArchivo(`documentos/${e.cid}/${e.pid}/${nombre}`, buf, "application/pdf", { token: crypto.randomUUID() });
                return { ok: true, nombre, url: enlace, bytes: buf.length, paginas: doc.getNumberOfPages(),
                    resumen: { venta: R.presupuesto.venta, costo_real: R.real.costo_total, margen: R.real.margen, cobrado: R.cobros.cobrado, saldo_por_cobrar: R.cobros.saldo_por_cobrar, faltantes: R.faltantes.length } };
            },
        },
    ];
};

module.exports.RUTAS = RUTAS;
module.exports.ARCHIVOS = ARCHIVOS;
module.exports.rendicion = rendicion;
