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
const ARCHIVOS = [/^documentos\/[^/]+\/[^/]+\/informe_final_[A-Za-z0-9_.-]+\.pdf$/, /^documentos\/sociedad\/rendiciones\/[A-Za-z0-9_.-]+\.pdf$/];

/** Arma la rendición completa de un proyecto. */
async function rendicion(al, cid, pid) {
    if (!ID.test(String(cid || "")) || !ID.test(String(pid || ""))) throw Object.assign(new Error("Proyecto inválido."), { status: 400 });
    const f = await F.calcular(al, cid, pid);
    const base = `proyectos/${cid}/${pid}`;
    const leer = (r) => al.leer(r).catch(() => null);
    const [pres, hist, lics, pagos, cajas, sups, cliente, subcliente] = await Promise.all([leer(`${base}/presupuesto`), leer(`${base}/historial_compras`), leer(`${base}/licitaciones`),
        leer(`${base}/pagos`), leer("caja_chica"), leer("supervisores"), leer(`clientes/${cid}/nombre`), leer(`${base}/subcliente`)]);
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
            detalle: motivoCompra(c, comp), monto: r2(c.total),
            documento: fac ? "factura" : "recibo", nro: fac ? fac.nro || null : null, nit: fac ? fac.nit || null : null, credito_fiscal: !!fac,
            medio: (comp && comp.pagado_con && comp.pagado_con.medio) || null, pagado_por: (comp && comp.pagado_con && comp.pagado_con.persona) || null,
            comprobante: url(c.comprobante) || url(comp && comp.comprobante) });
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
        const ps = filas(l.pagos).map(([k, p]) => ({ id: k, fecha: dia(p.fecha), monto: r2(p.monto), concepto: p.concepto || p.nota || null, comprobante: url(p.comprobante),
            pagado_por: (p.pagado_con && p.pagado_con.persona) || null }));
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
        proyecto: f.proyecto.nombre, cliente: cliente || cid, subcliente: typeof subcliente === "string" && subcliente.trim() ? subcliente.trim() : undefined, espacio: f.proyecto.espacio, cid, pid, version: f.venta.version || undefined,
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
        etiqueta: f.proyecto.espacio === "sociedad" ? ETIQUETA_SOCIEDAD : undefined,
        sociedad: f.proyecto.espacio === "sociedad" ? repartoSociedad({ venta, conImpuestos: !!(pres && pres.impuestos), costoReal, gastos, manoObra,
            cobrado: f.cobrado.pagos_proyecto, saldo: f.saldo_por_cobrar }) : undefined,
    };
}

// ------------------------------------------------------------------ Sociedad Rubik × Strativa (reglas de Renzo, 21/12)
const ETIQUETA_SOCIEDAD = "Sociedad Rubik × Strativa";
/** Reparto de la utilidad entre los socios (constante de la sociedad; sin pantalla). */
const REPARTO_SOCIEDAD = { strativa: 0.5, rubik: 0.5 };
const IMPUESTOS = 0.16;   // IVA 13 % + IT 3 % sobre la base (como presupuesto.html): en una venta con impuestos son 16/116 del total
const esStrativa = (quien) => /strativa/i.test(String(quien || ""));
/**
 * - Venta = la de Tesorería (monto de cierre o versión de trabajo + extras). Si el presupuesto va con impuestos, los
 *   impuestos (16/116 del total) son ENTEROS de Rubik (los declara y paga). El crédito fiscal de las compras no se cuenta.
 * - Utilidad = venta sin impuestos − costos (contratados). Se reparte 50/50.
 * - Le corresponde a Rubik: impuestos + costos que pagó Rubik + su parte; a Strativa: su parte + costos que pagó Strativa
 *   (pagado_por / pagado_con.persona con "Strativa"; si no hay dato, lo pagó Rubik).
 * - A transferir a Strativa: su parte en proporción a lo ya cobrado al cliente.
 */
function repartoSociedad({ venta, conImpuestos, costoReal, gastos, manoObra, cobrado, saldo }) {
    const impuestos = conImpuestos ? r2(venta * IMPUESTOS / (1 + IMPUESTOS)) : 0;
    const ventaSin = r2(venta - impuestos);
    const utilidad = r2(ventaSin - costoReal);
    const costosStrativa = r2(gastos.filter((g) => esStrativa(g.pagado_por)).reduce((s, g) => s + g.monto, 0)
        + manoObra.reduce((s, m) => s + m.pagos.filter((p) => esStrativa(p.pagado_por)).reduce((t, p) => t + p.monto, 0), 0));
    const costosRubik = r2(costoReal - costosStrativa);
    const parteStrativa = r2(utilidad * REPARTO_SOCIEDAD.strativa), parteRubik = r2(utilidad - parteStrativa);
    const corrStrativa = r2(parteStrativa + costosStrativa), corrRubik = r2(impuestos + costosRubik + parteRubik);
    const avance = venta > 0 ? Math.min(1, Math.max(0, cobrado / venta)) : 0;
    return {
        etiqueta: ETIQUETA_SOCIEDAD, venta, impuestos, venta_sin_impuestos: ventaSin, costos: costoReal, utilidad,
        reparto: { strativa_pct: REPARTO_SOCIEDAD.strativa * 100, rubik_pct: REPARTO_SOCIEDAD.rubik * 100, strativa: parteStrativa, rubik: parteRubik },
        costos_pagados_por: { rubik: costosRubik, strativa: costosStrativa },
        corresponde: { rubik: corrRubik, strativa: corrStrativa },
        cobrado, saldo_por_cobrar: saldo, a_transferir_strativa: r2(corrStrativa * avance),
        nota: "Impuestos (IVA 13% + IT 3%) enteros para Rubik; el crédito fiscal de las compras no se cuenta. Utilidad = venta sin impuestos − costos, 50/50. "
            + "Costos pagados por Strativa: los que dicen Strativa en pagado_por; el resto, Rubik. A transferir a Strativa: su parte en proporción a lo cobrado.",
    };
}

/** Motivo del gasto: la nota de la compra; si es genérica ("Compra", "Factura 123") o no hay, lo que se compró (ítems). */
function motivoCompra(h, comp) {
    const nota = String((comp && comp.nota) || (h && h.nota) || "").trim();
    const generica = !nota || /^(compra|factura\s*\S*)$/i.test(nota);
    const items = (comp && Array.isArray(comp.items) ? comp.items : []).filter((it) => it && it.material)
        .map((it) => `${it.material}${Number(it.cantidad) && Number(it.cantidad) !== 1 ? ` ×${it.cantidad}${it.unidad && it.unidad !== "und" ? ` ${it.unidad}` : ""}` : ""}`);
    if (!generica) return items.length ? `${nota} (${items.join(", ")})`.slice(0, 300) : nota;
    return items.length ? items.join(", ").slice(0, 300) : (nota || null);
}

// ------------------------------------------------------------------ comprobantes dentro del PDF
const HOSTS_COMPROBANTE = /^https:\/\/(firebasestorage\.googleapis\.com|storage\.googleapis\.com)\//;
/** Baja un comprobante (solo de Storage del proyecto) → { tipo: "JPEG"|"PNG"|"PDF"|null, data }. Nunca tira error. */
async function bajarComprobante(u) {
    if (!HOSTS_COMPROBANTE.test(String(u || ""))) return { tipo: null, motivo: "enlace externo" };
    try {
        const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 12000);
        const r = await fetch(u, { signal: ctrl.signal }); clearTimeout(t);
        if (!r.ok) return { tipo: null, motivo: `HTTP ${r.status}` };
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 6 * 1024 * 1024) return { tipo: null, motivo: "archivo muy grande" };
        if (buf[0] === 0xff && buf[1] === 0xd8) return { tipo: "JPEG", data: buf };
        if (buf[0] === 0x89 && buf[1] === 0x50) return { tipo: "PNG", data: buf };
        if (buf.slice(0, 4).toString() === "%PDF") return { tipo: "PDF" };
        return { tipo: null, motivo: "formato no soportado" };
    } catch (err) { return { tipo: null, motivo: "no se pudo bajar" }; }
}
/**
 * Anexo "COMPROBANTES": una página por comprobante (foto de la factura, recibo o transferencia) con su leyenda; los que son PDF
 * o no se pudieron bajar quedan con su enlace. lista: [{ titulo, url }]. bajar: inyectable (pruebas). Máximo 80.
 */
async function anexarComprobantes(doc, lista, bajar = bajarComprobante) {
    const con = (lista || []).filter((x) => x && x.url).slice(0, 80);
    if (!con.length) return { anexados: 0, solo_enlace: 0 };
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
    let anexados = 0, enlaces = 0;
    for (let i = 0; i < con.length; i += 4) {
        const bajados = await Promise.all(con.slice(i, i + 4).map((x) => bajar(x.url)));
        bajados.forEach((b, j) => {
            const x = con[i + j];
            doc.addPage();
            doc.setFontSize(11); doc.setFont(undefined, "bold"); doc.text(`COMPROBANTE ${i + j + 1}/${con.length}`, 14, 16); doc.setFont(undefined, "normal");
            doc.setFontSize(8.5); doc.text(doc.splitTextToSize(x.titulo || "", W - 28), 14, 22);
            doc.setTextColor(0, 0, 200); doc.textWithLink("Abrir el original", 14, 32, { url: x.url }); doc.setTextColor(0, 0, 0);
            if (b && (b.tipo === "JPEG" || b.tipo === "PNG")) {
                try {
                    const dataUrl = `data:image/${b.tipo.toLowerCase()};base64,${b.data.toString("base64")}`;
                    const pr = doc.getImageProperties(dataUrl);
                    const maxW = W - 28, maxH = H - 50, k = Math.min(maxW / pr.width, maxH / pr.height);
                    doc.addImage(dataUrl, b.tipo, 14, 38, pr.width * k, pr.height * k, undefined, "FAST");
                    anexados++; return;
                } catch (err) { /* cae al aviso */ }
            }
            enlaces++;
            doc.setFontSize(9); doc.text(b && b.tipo === "PDF" ? "Es un PDF: abrilo con el enlace de arriba." : `No se pudo incrustar (${(b && b.motivo) || "imagen inválida"}): abrilo con el enlace de arriba.`, 14, 42);
        });
    }
    return { anexados, solo_enlace: enlaces };
}
/** Lista de comprobantes de una rendición (gastos y pagos a contratistas), con su leyenda. */
function comprobantesDe(R, prefijo) {
    const p = prefijo ? `${prefijo} · ` : "";
    return R.gastos.filter((g) => g.comprobante).map((g) => ({ url: g.comprobante,
        titulo: `${p}${g.fecha || "s/f"} · ${g.tipo.replace("_", " ")} · ${g.proveedor || g.quien || ""} · ${g.documento || ""}${g.nro ? ` ${g.nro}` : ""} · Bs ${fBs(g.monto)}${g.detalle ? ` · ${g.detalle}` : ""}` }))
        .concat(R.mano_obra.flatMap((m) => m.pagos.filter((x) => x.comprobante).map((x) => ({ url: x.comprobante,
            titulo: `${p}${x.fecha || "s/f"} · pago a ${m.trabajador || "trabajador"} · Bs ${fBs(x.monto)}${x.concepto ? ` · ${x.concepto}` : ""}` }))));
}

// ------------------------------------------------------------------ PDF
const fBs = (n) => (Number(n) || 0).toLocaleString("es-BO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function pdfInforme(R, fecha) {
    const { jsPDF } = require("jspdf");
    require("jspdf-autotable").applyPlugin(jsPDF);
    const doc = new jsPDF();
    const ancho = doc.internal.pageSize.getWidth();
    doc.setFontSize(16); doc.setFont(undefined, "bold"); doc.text("INFORME FINAL DEL PROYECTO", 14, 18);
    if (R.etiqueta) { doc.setFontSize(9); doc.setTextColor(120, 60, 160); doc.text(R.etiqueta.toUpperCase(), ancho - 14, 18, { align: "right" }); doc.setTextColor(0, 0, 0); }
    doc.setFontSize(10); doc.setFont(undefined, "normal");
    doc.text(`Proyecto: ${R.proyecto}`, 14, 26); doc.text(`Cliente: ${R.cliente}${R.subcliente ? ` · ${R.subcliente}` : ""}`, 14, 31);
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
        ].concat(R.sociedad ? [["Impuestos (Rubik)", fBs(R.sociedad.impuestos)], ["Venta sin impuestos", fBs(R.sociedad.venta_sin_impuestos)], ["UTILIDAD (venta sin imp. − costos)", fBs(R.sociedad.utilidad)],
            [`Strativa ${R.sociedad.reparto.strativa_pct}%`, fBs(R.sociedad.reparto.strativa)], [`Rubik ${R.sociedad.reparto.rubik_pct}%`, fBs(R.sociedad.reparto.rubik)],
            ["Le corresponde a Rubik (imp. + costos + su parte)", fBs(R.sociedad.corresponde.rubik)], ["Le corresponde a Strativa", fBs(R.sociedad.corresponde.strativa)],
            ["A transferir a Strativa (según lo cobrado)", fBs(R.sociedad.a_transferir_strativa)]] : []) });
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
    if (R.sociedad) { doc.setFontSize(7.5); const y = doc.lastAutoTable.finalY + 10; if (y > doc.internal.pageSize.getHeight() - 30) doc.addPage(); doc.text(doc.splitTextToSize(R.sociedad.nota, doc.internal.pageSize.getWidth() - 28), 14, y > doc.internal.pageSize.getHeight() - 30 ? 20 : y); }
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
                description: "Genera el INFORME FINAL de un proyecto en PDF (resumen, presupuesto vs real, margen, gastos con enlace a cada comprobante, mano de obra, cobros, saldo y lo que falta rendir; al final, un ANEXO con la foto de cada factura, recibo y comprobante de pago) con los mismos números que rendicion_proyecto, y devuelve el enlace https de descarga y el nombre del archivo. No cambia datos del proyecto (solo guarda el PDF). En un proyecto de la Sociedad Rubik × Strativa sale marcado y con el reparto (impuestos para Rubik, utilidad 50/50, lo que le corresponde a cada uno). Para varios proyectos de la sociedad: rendicion_sociedad.",
                inputSchema: { type: "object", properties: Object.assign({ sin_comprobantes: { type: "boolean", description: "true: sin el anexo con las fotos de los comprobantes." } }, P), required: ["cid", "pid"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            },
            async correr(almacen, uid, e) {
                const R = await correr(almacen, e);
                const ahora = almacen.ahora();
                const fecha = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
                const doc = pdfInforme(R, fecha.split("-").reverse().join("/"));
                const anexo = e.sin_comprobantes === true ? null : await anexarComprobantes(doc, comprobantesDe(R), module.exports.bajarComprobante);
                const buf = Buffer.from(doc.output("arraybuffer"));
                const slug = String(R.proyecto).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60) || "proyecto";
                const nombre = `informe_final_${slug}_${fecha}.pdf`;
                const enlace = await almacen.subirArchivo(`documentos/${e.cid}/${e.pid}/${nombre}`, buf, "application/pdf", { token: crypto.randomUUID() });
                return { ok: true, nombre, url: enlace, bytes: buf.length, paginas: doc.getNumberOfPages(), comprobantes: anexo || undefined,
                    resumen: { venta: R.presupuesto.venta, costo_real: R.real.costo_total, margen: R.real.margen, cobrado: R.cobros.cobrado, saldo_por_cobrar: R.cobros.saldo_por_cobrar, faltantes: R.faltantes.length } };
            },
        },
        {
            def: {
                name: "rendicion_sociedad",
                title: "Rendición de la Sociedad Rubik × Strativa",
                description: "SOLO LECTURA. Rendición de cuentas de los proyectos de la SOCIEDAD Rubik × Strativa (espacio sociedad), por proyecto y consolidada, con las reglas de Renzo: venta de Tesorería (monto de cierre o versión de trabajo + extras); los impuestos (IVA 13% + IT 3%) son enteros de Rubik y el crédito fiscal no se cuenta; utilidad = venta sin impuestos − costos; Strativa 50% y Rubik 50%; le corresponde a Rubik impuestos + costos que pagó + su parte, y a Strativa su parte (+ costos que haya pagado); cobrado, saldo por cobrar y lo que hay que transferir a Strativa según lo cobrado. Con el detalle de costos (compras con proveedor, MOTIVO, nro y enlace al comprobante; contratistas con contrato, extras, pagado y saldo; caja chica y supervisores) y un PDF con enlace de descarga que al final ANEXA la foto de cada factura, recibo y comprobante de pago (FALTA donde no hay). Filtros: cid o cliente, subcliente (marca dentro del cliente, ej. PEPSI o CBN en STRATIVA), pid o proyectos [{cid, pid}], desde/hasta (fecha del proyecto, AAAA-MM-DD). Cada proyecto trae su subcliente y el total sale también por subcliente.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, cliente: { type: "string", maxLength: 120 }, pid: { type: "string" },
                    subcliente: { type: "string", description: "Opcional: solo los proyectos de ese subcliente (marca), ej. PEPSI." },
                    proyectos: { type: "array", maxItems: 60, items: { type: "object", properties: { cid: { type: "string" }, pid: { type: "string" } }, required: ["cid", "pid"] } },
                    desde: { type: "string" }, hasta: { type: "string" }, sin_pdf: { type: "boolean" },
                    sin_comprobantes: { type: "boolean", description: "true: el PDF sin el anexo con las fotos de los comprobantes." },
                } },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const ESP = require("../sociedad/espacio");
                const SUB = require("../proyectos/subcliente");
                const FECHA = /^\d{4}-\d{2}-\d{2}$/;
                if (e.desde && !FECHA.test(e.desde)) falla("desde: AAAA-MM-DD");
                if (e.hasta && !FECHA.test(e.hasta)) falla("hasta: AAAA-MM-DD");
                const al = acotar(almacen, RUTAS.concat([/^clientes$/, /^proyectos$/]));
                const clientes = (await al.leer("clientes")) || {};
                let cids = null;
                if (e.cid) cids = [e.cid];
                else if (e.cliente) {
                    const sa = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
                    cids = Object.keys(clientes).filter((k) => clientes[k] && sa(clientes[k].nombre).includes(sa(e.cliente)));
                    if (!cids.length) falla(`No encontré el cliente "${e.cliente}".`);
                }
                let elegidos = [];
                if (Array.isArray(e.proyectos) && e.proyectos.length) elegidos = e.proyectos.map((x) => ({ cid: x.cid, pid: x.pid }));
                else if (e.pid) { if (!e.cid) falla("Con pid, pasá también cid."); elegidos = [{ cid: e.cid, pid: e.pid }]; }
                else {
                    const todos = (await al.leer("proyectos")) || {};
                    Object.entries(todos).forEach(([cid, ps]) => {
                        if (cids && !cids.includes(cid)) return;
                        filas(ps).forEach(([pid, p]) => {
                            if (typeof p.nombre !== "string" || p.archivado === true) return;
                            if (ESP.espacioDe(p, clientes[cid]) !== "sociedad") return;
                            if (!SUB.esDelSubcliente(p, e.subcliente)) return;
                            const f = String(p.fecha_creacion || "").slice(0, 10);
                            if ((e.desde && f < e.desde) || (e.hasta && f > e.hasta)) return;
                            elegidos.push({ cid, pid });
                        });
                    });
                }
                if (!elegidos.length) falla(`No hay proyectos de la sociedad con esos filtros${e.subcliente ? ` (subcliente ${e.subcliente})` : ""}.`);
                if (elegidos.length > 60) falla(`Son ${elegidos.length} proyectos: filtrá por cliente o fechas (máximo 60).`);
                const proyectos = [], errores = [];
                for (const x of elegidos) {
                    try {
                        const R = await rendicion(al, x.cid, x.pid);
                        if (e.subcliente && !SUB.esDelSubcliente({ subcliente: R.subcliente }, e.subcliente)) { errores.push({ cid: x.cid, pid: x.pid, proyecto: R.proyecto, motivo: `no es del subcliente ${e.subcliente}` }); continue; }
                        if (!R.sociedad) { errores.push({ cid: x.cid, pid: x.pid, proyecto: R.proyecto, motivo: "no es de la sociedad (espacio rubik): no entra" }); continue; }
                        proyectos.push(R);
                    } catch (err) { errores.push({ cid: x.cid, pid: x.pid, motivo: String(err && err.message || err).slice(0, 150) }); }
                }
                if (!proyectos.length) falla("Ninguno de esos proyectos es de la sociedad." + (errores.length ? ` (${errores.map((x) => x.proyecto || x.pid).join(", ")})` : ""));
                const suma = (k) => r2(proyectos.reduce((s, R) => s + (Number(k(R)) || 0), 0));
                const total = { proyectos: proyectos.length, venta: suma((R) => R.sociedad.venta), impuestos: suma((R) => R.sociedad.impuestos), venta_sin_impuestos: suma((R) => R.sociedad.venta_sin_impuestos),
                    costos: suma((R) => R.sociedad.costos), utilidad: suma((R) => R.sociedad.utilidad), strativa: suma((R) => R.sociedad.reparto.strativa), rubik: suma((R) => R.sociedad.reparto.rubik),
                    corresponde_rubik: suma((R) => R.sociedad.corresponde.rubik), corresponde_strativa: suma((R) => R.sociedad.corresponde.strativa),
                    cobrado: suma((R) => R.sociedad.cobrado), saldo_por_cobrar: suma((R) => R.sociedad.saldo_por_cobrar), a_transferir_strativa: suma((R) => R.sociedad.a_transferir_strativa) };
                const porSub = {};
                proyectos.forEach((R) => { const k = R.subcliente || "(sin subcliente)"; const t = porSub[k] = porSub[k] || { proyectos: 0, venta: 0, utilidad: 0, corresponde_strativa: 0, cobrado: 0, a_transferir_strativa: 0 };
                    t.proyectos++; t.venta = r2(t.venta + R.sociedad.venta); t.utilidad = r2(t.utilidad + R.sociedad.utilidad); t.corresponde_strativa = r2(t.corresponde_strativa + R.sociedad.corresponde.strativa);
                    t.cobrado = r2(t.cobrado + R.sociedad.cobrado); t.a_transferir_strativa = r2(t.a_transferir_strativa + R.sociedad.a_transferir_strativa); });
                const salida = { etiqueta: ETIQUETA_SOCIEDAD, reparto: REPARTO_SOCIEDAD, subcliente: e.subcliente ? String(e.subcliente).toUpperCase() : undefined, total,
                    por_subcliente: Object.keys(porSub).length > 1 || (Object.keys(porSub)[0] && Object.keys(porSub)[0] !== "(sin subcliente)") ? porSub : undefined,
                    proyectos: proyectos.map((R) => ({ proyecto: R.proyecto, cliente: R.cliente, subcliente: R.subcliente, cid: R.cid, pid: R.pid, ...R.sociedad, nota: undefined,
                        costos_detalle: { compras: R.gastos.filter((g) => g.tipo === "compra").map((g) => ({ fecha: g.fecha, proveedor: g.proveedor, motivo: g.detalle || null, documento: g.documento, nro: g.nro, monto: g.monto, comprobante: g.comprobante || null, pagado_por: g.pagado_por || undefined })),
                            otros_gastos: R.gastos.filter((g) => g.tipo !== "compra").map((g) => ({ tipo: g.tipo, fecha: g.fecha, detalle: g.detalle, quien: g.quien || g.proveedor, monto: g.monto, comprobante: g.comprobante || null })),
                            contratistas: R.mano_obra.map((m) => ({ trabajador: m.trabajador, contrato: m.contrato, extras: m.extras, pagado: m.pagado, saldo: m.saldo,
                                pagos: m.pagos.map((x) => ({ fecha: x.fecha, monto: x.monto, concepto: x.concepto, comprobante: x.comprobante || null })) })) },
                        _comprobantes: comprobantesDe(R, R.proyecto),
                        faltantes: R.faltantes.length || undefined })),
                    no_incluidos: errores.length ? errores : undefined, nota: proyectos[0].sociedad.nota };
                if (e.sin_pdf === true) { salida.proyectos.forEach((x) => { delete x._comprobantes; }); return salida; }
                // PDF: consolidado + una sección por proyecto con su reparto y el detalle de costos
                const crypto = require("crypto");
                const { jsPDF } = require("jspdf"); require("jspdf-autotable").applyPlugin(jsPDF);
                const doc = new jsPDF(); const W = doc.internal.pageSize.getWidth();
                const hoy = new Date(almacen.ahora() - 4 * 3600 * 1000).toISOString().slice(0, 10);
                doc.setFontSize(15); doc.setFont(undefined, "bold"); doc.text("RENDICIÓN DE CUENTAS", 14, 18);
                doc.setFontSize(10); doc.setTextColor(120, 60, 160); doc.text(ETIQUETA_SOCIEDAD.toUpperCase(), 14, 24); doc.setTextColor(0, 0, 0); doc.setFont(undefined, "normal");
                doc.text(`Fecha: ${hoy.split("-").reverse().join("/")} · ${proyectos.length} proyecto(s)${salida.subcliente ? ` · ${salida.subcliente}` : ""}`, W - 14, 18, { align: "right" });
                const filaRep = (t) => [["Venta (con impuestos)", fBs(t.venta)], ["Impuestos IVA+IT (Rubik)", fBs(t.impuestos)], ["Venta sin impuestos", fBs(t.venta_sin_impuestos)],
                    ["Costos", fBs(t.costos)], ["UTILIDAD", fBs(t.utilidad)], [`Strativa ${REPARTO_SOCIEDAD.strativa * 100}%`, fBs(t.strativa)], [`Rubik ${REPARTO_SOCIEDAD.rubik * 100}%`, fBs(t.rubik)],
                    ["LE CORRESPONDE A RUBIK", fBs(t.corresponde_rubik)], ["LE CORRESPONDE A STRATIVA", fBs(t.corresponde_strativa)],
                    ["Cobrado", fBs(t.cobrado)], ["Saldo por cobrar", fBs(t.saldo_por_cobrar)], ["A TRANSFERIR A STRATIVA (según lo cobrado)", fBs(t.a_transferir_strativa)]];
                doc.autoTable({ startY: 30, head: [["CONSOLIDADO", "Bs"]], theme: "grid", styles: { fontSize: 9 }, columnStyles: { 1: { halign: "right" } }, body: filaRep(total) });
                doc.autoTable({ startY: doc.lastAutoTable.finalY + 6, head: [["Proyecto", "Venta", "Imp.", "Costos", "Utilidad", "Strativa", "Rubik", "Cobrado", "A transferir"]], styles: { fontSize: 7.5 },
                    columnStyles: { 1: { halign: "right" }, 2: { halign: "right" }, 3: { halign: "right" }, 4: { halign: "right" }, 5: { halign: "right" }, 6: { halign: "right" }, 7: { halign: "right" }, 8: { halign: "right" } },
                    body: salida.proyectos.map((x) => [(x.subcliente && !salida.subcliente ? `[${x.subcliente}] ` : "") + x.proyecto, fBs(x.venta), fBs(x.impuestos), fBs(x.costos), fBs(x.utilidad), fBs(x.corresponde.strativa), fBs(x.corresponde.rubik), fBs(x.cobrado), fBs(x.a_transferir_strativa)]) });
                for (const x of salida.proyectos) {
                    doc.addPage();
                    doc.setFontSize(12); doc.setFont(undefined, "bold"); doc.text(`${x.proyecto}`, 14, 18); doc.setFont(undefined, "normal");
                    doc.setFontSize(9); doc.text(`Cliente: ${x.cliente}${x.subcliente ? ` · ${x.subcliente}` : ""} · ${ETIQUETA_SOCIEDAD}`, 14, 24);
                    doc.autoTable({ startY: 28, head: [["Reparto", "Bs"]], theme: "grid", styles: { fontSize: 8.5 }, columnStyles: { 1: { halign: "right" } },
                        body: filaRep({ venta: x.venta, impuestos: x.impuestos, venta_sin_impuestos: x.venta_sin_impuestos, costos: x.costos, utilidad: x.utilidad, strativa: x.reparto.strativa, rubik: x.reparto.rubik,
                            corresponde_rubik: x.corresponde.rubik, corresponde_strativa: x.corresponde.strativa, cobrado: x.cobrado, saldo_por_cobrar: x.saldo_por_cobrar, a_transferir_strativa: x.a_transferir_strativa }) });
                    const c = x.costos_detalle;
                    const enlace = (lista, campo) => (d) => {
                        if (d.section !== "body" || d.column.index !== d.table.columns.length - 1) return;
                        const g = lista[d.row.index];
                        if (g && g[campo]) { doc.setTextColor(0, 0, 200); doc.textWithLink("Ver", d.cell.x + 2, d.cell.y + d.cell.height / 2 + 1, { url: g[campo] }); doc.setTextColor(0, 0, 0); }
                    };
                    const marca = (u) => (u ? "" : "FALTA");
                    if (c.compras.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 5, head: [["Compras: fecha", "Proveedor", "Motivo", "Doc.", "Nro", "Bs", "Comp."]], styles: { fontSize: 7.5 }, columnStyles: { 2: { cellWidth: 55 }, 5: { halign: "right" } },
                        body: c.compras.map((g) => [g.fecha || "", g.proveedor || "", g.motivo || "(sin motivo)", g.documento || "", g.nro || "", fBs(g.monto), marca(g.comprobante)]), didDrawCell: enlace(c.compras, "comprobante") });
                    if (c.contratistas.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 5, head: [["Contratista", "Contrato", "Extras", "Pagado", "Saldo"]], styles: { fontSize: 7.5 },
                        columnStyles: { 1: { halign: "right" }, 2: { halign: "right" }, 3: { halign: "right" }, 4: { halign: "right" } },
                        body: c.contratistas.map((m) => [m.trabajador || "", fBs(m.contrato), fBs(m.extras), fBs(m.pagado), fBs(m.saldo)]) });
                    const pagosC = c.contratistas.flatMap((m) => m.pagos.map((x) => Object.assign({ trabajador: m.trabajador }, x)));
                    if (pagosC.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 3, head: [["Pagos a contratistas: fecha", "Trabajador", "Concepto", "Bs", "Comp."]], styles: { fontSize: 7.5 }, columnStyles: { 3: { halign: "right" } },
                        body: pagosC.map((x) => [x.fecha || "", x.trabajador || "", String(x.concepto || "").slice(0, 60), fBs(x.monto), marca(x.comprobante)]), didDrawCell: enlace(pagosC, "comprobante") });
                    if (c.otros_gastos.length) doc.autoTable({ startY: doc.lastAutoTable.finalY + 5, head: [["Otros gastos", "Fecha", "Detalle", "Bs", "Comp."]], styles: { fontSize: 7.5 }, columnStyles: { 3: { halign: "right" } },
                        body: c.otros_gastos.map((g) => [g.tipo.replace("_", " ") + (g.quien ? ` · ${g.quien}` : ""), g.fecha || "", String(g.detalle || "").slice(0, 50), fBs(g.monto), marca(g.comprobante)]), didDrawCell: enlace(c.otros_gastos, "comprobante") });
                }
                doc.setFontSize(7.5); doc.text(doc.splitTextToSize(salida.nota, W - 28), 14, doc.internal.pageSize.getHeight() - 22);
                const todosComp = salida.proyectos.flatMap((x) => x._comprobantes);
                salida.proyectos.forEach((x) => { delete x._comprobantes; });
                salida.comprobantes = { con_archivo: todosComp.length, faltan: salida.proyectos.reduce((s, x) => s + x.costos_detalle.compras.filter((g) => !g.comprobante).length
                    + x.costos_detalle.otros_gastos.filter((g) => !g.comprobante).length + x.costos_detalle.contratistas.reduce((t, m) => t + m.pagos.filter((p) => !p.comprobante).length, 0), 0) };
                if (e.sin_comprobantes !== true) Object.assign(salida.comprobantes, await anexarComprobantes(doc, todosComp, module.exports.bajarComprobante));
                const buf = Buffer.from(doc.output("arraybuffer"));
                const nombre = `rendicion_sociedad_${salida.subcliente ? `${salida.subcliente.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_")}_` : ""}${hoy}.pdf`;
                try {
                    const url = await almacen.subirArchivo(`documentos/sociedad/rendiciones/${nombre}`, buf, "application/pdf", { token: crypto.randomUUID() });
                    salida.pdf = { nombre, url, paginas: doc.getNumberOfPages(), bytes: buf.length };
                } catch (err) { salida.pdf = { error: `no se pudo guardar el PDF: ${String(err && err.message || err).slice(0, 200)}` }; }
                return salida;
            },
        },
    ];
};

module.exports.RUTAS = RUTAS;
module.exports.bajarComprobante = bajarComprobante;   // reemplazable en las pruebas
module.exports.motivoCompra = motivoCompra;
module.exports.ARCHIVOS = ARCHIVOS;
module.exports.rendicion = rendicion;
module.exports.REPARTO_SOCIEDAD = REPARTO_SOCIEDAD;
module.exports.repartoSociedad = repartoSociedad;
