/**
 * Paquete para el contador: compras y ventas facturadas de un período (Impuestos Nacionales / SIAT).
 *
 *   paquete(almacen, b, deps) → { periodo, resumen, observaciones, excel?: {nombre, url}, pdf?: {nombre, url} }
 *     b: { mes: "AAAA-MM" } | { desde: "AAAA-MM", hasta: "AAAA-MM" } (hasta 12 meses), incluir?: "ambos"|"excel"|"pdf"
 *
 * - Lee lo MISMO que la pestaña Impuestos de Tesorería: /compras_facturadas (crédito fiscal: compras, rendiciones y
 *   facturas cargadas a mano) y /ingresos con is_facturado (facturas de venta). Las anuladas no cuentan.
 * - Excel: hojas Resumen, Compras_SIAT y Ventas_SIAT (mismas columnas que el botón "RCV Excel" de la app), Detalle
 *   (proyecto, concepto, enlace a la factura escaneada) y Observaciones (sin código de autorización, NIT raro, sin foto,
 *   repetidas). PDF: resumen por mes, libros de compras y ventas y, al final, cada factura escaneada a página completa
 *   (las que están en PDF se pasan a imagen, hasta 3 páginas).
 * - No cambia ningún dato. Los archivos quedan en Storage (documentos/impuestos/…) con enlace de descarga. Si los datos
 *   del período no cambiaron, devuelve los mismos archivos al toque (documentos_impuestos/{periodo}): así un pedido que
 *   tardó (muchas fotos) se puede repetir sin esperar de nuevo.
 */
const crypto = require("crypto");

const RUTAS = [/^compras_facturadas$/, /^ingresos$/, /^documentos_impuestos\/[0-9_a-]+$/];
const ARCHIVOS = [/^documentos\/impuestos\/[0-9_a-]+\/[A-Za-z0-9_.-]+\.(pdf|xlsx)$/];
const IMG_OK = /^https:\/\/(firebasestorage\.googleapis\.com|storage\.googleapis\.com)\//;
const MAX_ARCHIVO = 15 * 1024 * 1024;
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

class ErrorImpuestos extends Error { constructor(m, status = 400) { super(m); this.status = status; } }
const falla = (m, s) => { throw new ErrorImpuestos(m, s); };
const r2 = (x) => Math.round((parseFloat(x) || 0) * 100) / 100;
const vigente = (x) => x && typeof x === "object" && !x.anulada && x.estado !== "anulada";
const mesDe = (f) => (typeof f === "string" && /^\d{4}-\d{2}-\d{2}/.test(f) ? f.slice(0, 7) : null);
const fechaSin = (f) => (f ? String(f).slice(0, 10).split("-").reverse().join("/") : "");
const nombreMes = (m) => `${MESES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const digitos = (t) => String(t || "").replace(/\D/g, "");

/** Meses del período (AAAA-MM), en orden. */
function meses(b) {
    const ok = (m) => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
    let d = b.mes, h = b.mes;
    if (!d) { d = b.desde; h = b.hasta || b.desde; }
    if (!ok(d) || !ok(h)) falla("Decime el mes (AAAA-MM, ej. 2026-11) o desde/hasta.");
    if (h < d) falla("hasta es anterior a desde.");
    const out = [];
    let [a, m] = d.split("-").map(Number);
    while (`${a}-${String(m).padStart(2, "0")}` <= h) {
        out.push(`${a}-${String(m).padStart(2, "0")}`);
        if (out.length > 12) falla("Máximo 12 meses por pedido.");
        m++; if (m > 12) { m = 1; a++; }
    }
    return out;
}

/** Compras y ventas del período, ordenadas por fecha, con sus observaciones. */
async function datos(almacen, ms) {
    const [cf, ing] = await Promise.all([almacen.leer("compras_facturadas"), almacen.leer("ingresos")]);
    const en = new Set(ms);
    const compras = Object.entries(cf || {}).filter(([, c]) => vigente(c) && en.has(mesDe(c.fecha)))
        .map(([id, c]) => ({ id, fecha: String(c.fecha).slice(0, 10), nit: String(c.nit || "").trim(), proveedor: String(c.razon_social || c.proveedor || "").trim(),
            nro: String(c.nro_factura || "").trim(), cuf: String(c.cuf || "").trim(), monto: r2(c.monto), concepto: String(c.descripcion || "").trim(),
            proyecto: c.proyecto ? String(c.proyecto) : "", origen: c.origen === "rendicion" ? "rendición" : (c.compra_id ? "compra" : "manual"), foto: c.comprobante || null }))
        .sort((a, b) => a.fecha.localeCompare(b.fecha) || a.proveedor.localeCompare(b.proveedor));
    const ventas = Object.entries(ing || {}).filter(([, v]) => vigente(v) && v.is_facturado && en.has(mesDe(v.fecha)))
        .map(([id, v]) => ({ id, fecha: String(v.fecha).slice(0, 10), nit: String(v.nit || "").trim(), cliente: String(v.cliente_rs || "").trim(),
            nro: String(v.nro_factura || "").trim(), cuf: String(v.cuf || "").trim(), monto: r2(v.monto), proyecto: v.proyecto ? String(v.proyecto) : "",
            cobro: v.estado_cobro === "cobrado" ? "cobrada" : "por cobrar", foto: v.archivo || v.comprobante || null }))
        .sort((a, b) => a.fecha.localeCompare(b.fecha) || (Number(a.nro) || 0) - (Number(b.nro) || 0));

    const obs = [];
    const quien = (x) => `${x.fecha} · fact. ${x.nro || "s/n"} · ${x.proveedor || x.cliente || "sin nombre"} · Bs ${x.monto}`;
    const vistas = {};
    compras.forEach((c) => {
        if (!c.cuf) obs.push({ libro: "Compras", factura: quien(c), problema: "Sin código de autorización (CUF): el SIAT lo pide para el crédito fiscal." });
        if (digitos(c.nit).length < 5) obs.push({ libro: "Compras", factura: quien(c), problema: "NIT del proveedor vacío o incompleto." });
        if (!c.foto) obs.push({ libro: "Compras", factura: quien(c), problema: "Sin foto de la factura." });
        if (!(c.monto > 0)) obs.push({ libro: "Compras", factura: quien(c), problema: "Monto en cero." });
        const k = `${digitos(c.nit)}|${c.nro}`;
        if (c.nro && vistas[k]) obs.push({ libro: "Compras", factura: quien(c), problema: `Repetida: mismo NIT y número que la del ${vistas[k]}.` });
        vistas[k] = c.fecha;
    });
    ventas.forEach((v) => {
        if (!v.cuf) obs.push({ libro: "Ventas", factura: quien(v), problema: "Sin código de autorización (CUF)." });
        if (!digitos(v.nit)) obs.push({ libro: "Ventas", factura: quien(v), problema: "Sin NIT/CI del cliente." });
        if (!v.cliente) obs.push({ libro: "Ventas", factura: quien(v), problema: "Sin razón social del cliente." });
    });
    return { compras, ventas, observaciones: obs };
}

/** Totales por mes y del período (orientativo: el contador aplica saldos a favor anteriores y la compensación IUE–IT). */
function resumen(ms, compras, ventas) {
    const porMes = ms.map((m) => {
        const v = r2(ventas.filter((x) => x.fecha.startsWith(m)).reduce((s, x) => s + x.monto, 0));
        const c = r2(compras.filter((x) => x.fecha.startsWith(m)).reduce((s, x) => s + x.monto, 0));
        const deb = r2(v * 0.13), cred = r2(c * 0.13);
        return { mes: m, ventas: v, facturas_venta: ventas.filter((x) => x.fecha.startsWith(m)).length, debito_fiscal: deb, it: r2(v * 0.03),
            compras: c, facturas_compra: compras.filter((x) => x.fecha.startsWith(m)).length, credito_fiscal: cred, saldo_iva: r2(deb - cred) };
    });
    const suma = (k) => r2(porMes.reduce((s, x) => s + x[k], 0));
    return { por_mes: porMes, total: { ventas: suma("ventas"), debito_fiscal: suma("debito_fiscal"), it: suma("it"), compras: suma("compras"),
        credito_fiscal: suma("credito_fiscal"), saldo_iva: suma("saldo_iva"), facturas_venta: ventas.length, facturas_compra: compras.length } };
}

// ------------------------------------------------------------------ Excel
const filaCompraSiat = (c, i) => ({
    "N°": i + 1, "NIT PROVEEDOR": c.nit || "0", "RAZON SOCIAL PROVEEDOR": c.proveedor || "S/N", "CODIGO DE AUTORIZACION": c.cuf || "0",
    "NUMERO FACTURA": c.nro || "0", "NUMERO DUI/DIM": "0", "FECHA DE FACTURA/DUI/DIM": fechaSin(c.fecha), "IMPORTE TOTAL COMPRA": c.monto,
    "IMPORTE ICE": 0, "IMPORTE IEHD": 0, "IPJ": 0, "TASAS": 0, "OTRO NO SUJETO A CREDITO FISCAL": 0, "IMPORTES EXENTOS": 0,
    "IMPORTE COMPRAS GRAVADAS A TASA CERO": 0, "SUBTOTAL": c.monto, "DESCUENTOS / BONIFICACIONES / REBAJAS SUJETAS AL IVA": 0, "IMPORTE GIFT CARD": 0,
    "IMPORTE BASE CREDITO FISCAL": c.monto, "CREDITO FISCAL": r2(c.monto * 0.13), "TIPO COMPRA": "1", "CODIGO DE CONTROL": "0",
});
const filaVentaSiat = (v, i) => ({
    "N°": i + 1, "FECHA DE FACTURA": fechaSin(v.fecha), "NÚMERO DE FACTURA": v.nro || "0", "CÓDIGO DE AUTORIZACIÓN": v.cuf || "0",
    "NIT/CI CLIENTE": v.nit || "0", "COMPLEMENTO": "", "RAZÓN SOCIAL CLIENTE": v.cliente || "S/N", "IMPORTE TOTAL VENTA": v.monto,
    "IMPORTE ICE": 0, "IMPORTE IEHD": 0, "IPJ": 0, "TASAS": 0, "OTROS NO SUJETOS AL IVA": 0, "EXPORTACIONES Y OPERACIONES EXENTAS": 0,
    "VENTAS GRAVADAS A TASA CERO": 0, "SUBTOTAL": v.monto, "DESCUENTOS, BONIFICACIONES Y REBAJAS OTORGADAS": 0, "IMPORTE GIFT CARD": 0,
    "IMPORTE BASE DÉBITO FISCAL": v.monto, "DÉBITO FISCAL": r2(v.monto * 0.13), "ESTADO": "V", "CÓDIGO DE CONTROL": "0",
});

async function excel(etiqueta, d, res) {
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    wb.creator = "Rubik OS"; wb.created = new Date(0);   // fijo: el mismo período da el mismo archivo
    const MONEDA = "#,##0.00";
    const hoja = (nombre, filas, cols) => {
        const ws = wb.addWorksheet(nombre);
        const claves = cols || (filas[0] ? Object.keys(filas[0]) : ["(sin registros)"]);
        ws.columns = claves.map((k) => ({ header: k, key: k, width: Math.min(45, Math.max(10, k.length + 2)) }));
        filas.forEach((f) => ws.addRow(f));
        ws.getRow(1).font = { bold: true };
        ws.views = [{ state: "frozen", ySplit: 1 }];
        return ws;
    };
    const rs = hoja("Resumen", res.por_mes.map((m) => ({ "Mes": nombreMes(m.mes), "Ventas facturadas": m.ventas, "N° facturas de venta": m.facturas_venta,
        "Débito fiscal 13%": m.debito_fiscal, "IT 3%": m.it, "Compras facturadas": m.compras, "N° facturas de compra": m.facturas_compra,
        "Crédito fiscal 13%": m.credito_fiscal, "Saldo IVA (débito − crédito)": m.saldo_iva })));
    const t = res.total;
    rs.addRow({ "Mes": "TOTAL", "Ventas facturadas": t.ventas, "N° facturas de venta": t.facturas_venta, "Débito fiscal 13%": t.debito_fiscal, "IT 3%": t.it,
        "Compras facturadas": t.compras, "N° facturas de compra": t.facturas_compra, "Crédito fiscal 13%": t.credito_fiscal, "Saldo IVA (débito − crédito)": t.saldo_iva }).font = { bold: true };
    rs.addRow({});
    rs.addRow({ "Mes": `Período: ${etiqueta}. Saldo IVA positivo = a pagar; negativo = a favor. Cálculo orientativo: el contador aplica los saldos a favor de meses anteriores, la actualización y la compensación IUE–IT.` });
    rs.eachRow((row, n) => { if (n > 1) row.eachCell((c) => { if (typeof c.value === "number") c.numFmt = MONEDA; }); });
    // N° de facturas sin decimales
    rs.getColumn("N° facturas de venta").numFmt = "0"; rs.getColumn("N° facturas de compra").numFmt = "0";
    hoja("Compras_SIAT", d.compras.map(filaCompraSiat), Object.keys(filaCompraSiat({}, 0)));
    hoja("Ventas_SIAT", d.ventas.map(filaVentaSiat), Object.keys(filaVentaSiat({}, 0)));
    const det = hoja("Detalle", d.compras.map((c) => ({ "Libro": "Compra", "Fecha": fechaSin(c.fecha), "Factura": c.nro, "NIT": c.nit, "Nombre": c.proveedor,
        "Monto": c.monto, "Proyecto": c.proyecto, "Concepto": c.concepto, "Origen": c.origen, "Factura escaneada": c.foto ? { text: "Ver factura", hyperlink: c.foto } : "SIN FOTO" }))
        .concat(d.ventas.map((v) => ({ "Libro": "Venta", "Fecha": fechaSin(v.fecha), "Factura": v.nro, "NIT": v.nit, "Nombre": v.cliente, "Monto": v.monto,
            "Proyecto": v.proyecto, "Concepto": v.cobro, "Origen": "", "Factura escaneada": v.foto ? { text: "Ver factura", hyperlink: v.foto } : "" }))),
    ["Libro", "Fecha", "Factura", "NIT", "Nombre", "Monto", "Proyecto", "Concepto", "Origen", "Factura escaneada"]);
    det.getColumn("Monto").numFmt = MONEDA;
    hoja("Observaciones", d.observaciones.length ? d.observaciones.map((o) => ({ "Libro": o.libro, "Factura": o.factura, "Qué revisar": o.problema }))
        : [{ "Libro": "", "Factura": "", "Qué revisar": "Sin observaciones." }], ["Libro", "Factura", "Qué revisar"]);
    // los montos del SIAT con 2 decimales
    ["Compras_SIAT", "Ventas_SIAT"].forEach((n) => wb.getWorksheet(n).eachRow((row, k) => { if (k > 1) row.eachCell((c) => { if (typeof c.value === "number" && c.col > 7) c.numFmt = MONEDA; }); }));
    return Buffer.from(await wb.xlsx.writeBuffer());
}

// ------------------------------------------------------------------ PDF
/** Baja una factura escaneada: foto → JPEG legible; PDF → sus páginas como JPEG (hasta 3). [] si no se puede. */
async function imagenesDeFactura(url, deps) {
    if (!url || !IMG_OK.test(url)) return [];
    try {
        const buf = await deps.bajar(url);
        if (!buf || !buf.length || buf.length > MAX_ARCHIVO) return [];
        if (buf.slice(0, 5).toString() === "%PDF-") {
            const pags = await deps.paginasPdf(buf);
            return pags.slice(0, 3).map((p) => ({ jpg: p.jpg, w: p.ancho, h: p.alto }));
        }
        const sharp = require("sharp");
        const { data, info } = await sharp(buf, { failOn: "none" }).rotate().resize({ width: 1500, height: 1500, fit: "inside", withoutEnlargement: true })
            .flatten({ background: "#ffffff" }).jpeg({ quality: 72, mozjpeg: true }).toBuffer({ resolveWithObject: true });
        return [{ jpg: data, w: info.width, h: info.height }];
    } catch (e) { console.warn("[impuestos] factura:", String(e.message).slice(0, 120)); return []; }
}

/** De a varias a la vez (muchas fotos en un mes). */
async function enParalelo(lista, n, fn) {
    const out = new Array(lista.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => { while (i < lista.length) { const k = i++; out[k] = await fn(lista[k], k); } }));
    return out;
}

async function pdf(etiqueta, ms, d, res, deps, generado) {
    const { jsPDF } = require("jspdf");
    require("jspdf-autotable").applyPlugin(jsPDF);
    const doc = new jsPDF({ compress: true });
    const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight(), M = 12;
    const bs = (x) => `${r2(x).toLocaleString("es-BO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const titulo = (t, y) => { doc.setFontSize(13); doc.setFont(undefined, "bold"); doc.setTextColor(0, 90, 200); doc.text(t, M, y); doc.setTextColor(30); };

    titulo("Compras y ventas facturadas — para el contador", 16);
    doc.setFontSize(9); doc.setFont(undefined, "normal"); doc.setTextColor(90);
    doc.text(`Rubik Bolivia · Período: ${etiqueta} · Generado: ${generado}`, M, 22);
    const t = res.total;
    doc.autoTable({ startY: 27, head: [["Mes", "Ventas", "Débito 13%", "IT 3%", "Compras", "Crédito 13%", "Saldo IVA"]],
        body: res.por_mes.map((m) => [nombreMes(m.mes), bs(m.ventas), bs(m.debito_fiscal), bs(m.it), bs(m.compras), bs(m.credito_fiscal), bs(m.saldo_iva)])
            .concat([[{ content: "TOTAL", styles: { fontStyle: "bold" } }, bs(t.ventas), bs(t.debito_fiscal), bs(t.it), bs(t.compras), bs(t.credito_fiscal), { content: bs(t.saldo_iva), styles: { fontStyle: "bold" } }]]),
        styles: { fontSize: 8.5, cellPadding: 2, halign: "right" }, columnStyles: { 0: { halign: "left" } }, headStyles: { fillColor: [0, 90, 200], halign: "center" }, margin: { left: M, right: M } });
    let y = doc.lastAutoTable.finalY + 5;
    doc.setFontSize(7.5); doc.setTextColor(110);
    doc.text(doc.splitTextToSize(`${t.facturas_compra} facturas de compra y ${t.facturas_venta} de venta. Saldo IVA positivo = a pagar; negativo = a favor. Orientativo: el contador aplica saldos a favor anteriores, actualización y compensación IUE–IT. Las facturas escaneadas están al final.`, PW - 2 * M), M, y);
    y += 10;
    if (d.observaciones.length) {
        doc.setFontSize(10); doc.setFont(undefined, "bold"); doc.setTextColor(200, 60, 30); doc.text(`Para revisar (${d.observaciones.length})`, M, y);
        doc.autoTable({ startY: y + 2, head: [["Libro", "Factura", "Qué revisar"]], body: d.observaciones.map((o) => [o.libro, o.factura, o.problema]),
            styles: { fontSize: 7.5, cellPadding: 1.6 }, headStyles: { fillColor: [200, 90, 40] }, columnStyles: { 0: { cellWidth: 16 }, 1: { cellWidth: 80 } }, margin: { left: M, right: M } });
    }

    for (const m of ms) {
        const cs = d.compras.filter((x) => x.fecha.startsWith(m)), vs = d.ventas.filter((x) => x.fecha.startsWith(m));
        if (!cs.length && !vs.length) continue;
        doc.addPage("a4", "landscape");
        const PWl = doc.internal.pageSize.getWidth();
        titulo(`Libro de compras — ${nombreMes(m)}`, 14);
        doc.autoTable({ startY: 18, head: [["N°", "Fecha", "NIT", "Proveedor", "N° fact.", "Cód. autorización", "Importe", "Crédito 13%", "Proyecto / concepto"]],
            body: cs.length ? cs.map((c, i) => [i + 1, fechaSin(c.fecha), c.nit || "—", c.proveedor || "S/N", c.nro || "—", c.cuf || "FALTA", bs(c.monto), bs(c.monto * 0.13), [c.proyecto, c.concepto].filter(Boolean).join(" · ").slice(0, 70)])
                .concat([[{ content: "TOTAL", colSpan: 6, styles: { fontStyle: "bold", halign: "right" } }, { content: bs(cs.reduce((s, x) => s + x.monto, 0)), styles: { fontStyle: "bold" } }, { content: bs(cs.reduce((s, x) => s + x.monto, 0) * 0.13), styles: { fontStyle: "bold" } }, ""]])
                : [[{ content: "Sin compras facturadas.", colSpan: 9 }]],
            styles: { fontSize: 7, cellPadding: 1.4, overflow: "linebreak" }, headStyles: { fillColor: [120, 60, 190] },
            columnStyles: { 5: { cellWidth: 42, fontSize: 5.5 }, 6: { halign: "right" }, 7: { halign: "right" } }, margin: { left: M, right: M }, tableWidth: PWl - 2 * M });
        let yv = doc.lastAutoTable.finalY + 8;
        if (yv > doc.internal.pageSize.getHeight() - 30) { doc.addPage("a4", "landscape"); yv = 14; }
        titulo(`Libro de ventas — ${nombreMes(m)}`, yv);
        doc.autoTable({ startY: yv + 4, head: [["N°", "Fecha", "N° fact.", "Cód. autorización", "NIT/CI", "Cliente", "Importe", "Débito 13%", "Proyecto", "Cobro"]],
            body: vs.length ? vs.map((v, i) => [i + 1, fechaSin(v.fecha), v.nro || "—", v.cuf || "FALTA", v.nit || "—", v.cliente || "S/N", bs(v.monto), bs(v.monto * 0.13), v.proyecto.slice(0, 40), v.cobro])
                .concat([[{ content: "TOTAL", colSpan: 6, styles: { fontStyle: "bold", halign: "right" } }, { content: bs(vs.reduce((s, x) => s + x.monto, 0)), styles: { fontStyle: "bold" } }, { content: bs(vs.reduce((s, x) => s + x.monto, 0) * 0.13), styles: { fontStyle: "bold" } }, "", ""]])
                : [[{ content: "Sin ventas facturadas.", colSpan: 10 }]],
            styles: { fontSize: 7, cellPadding: 1.4, overflow: "linebreak" }, headStyles: { fillColor: [0, 90, 200] },
            columnStyles: { 3: { cellWidth: 42, fontSize: 5.5 }, 6: { halign: "right" }, 7: { halign: "right" } }, margin: { left: M, right: M }, tableWidth: PWl - 2 * M });
    }

    // Anexo: cada factura escaneada a página completa
    const todas = d.compras.map((c) => ({ libro: "COMPRA", x: c, nombre: c.proveedor })).concat(d.ventas.map((v) => ({ libro: "VENTA", x: v, nombre: v.cliente })));
    const imgs = await enParalelo(todas, 6, (f) => imagenesDeFactura(f.x.foto, deps));
    let sinFoto = 0, conFoto = 0;
    todas.forEach((f, k) => {
        const lista = imgs[k] || [];
        if (!lista.length) { if (f.libro === "COMPRA") sinFoto++; return; }
        conFoto++;
        lista.forEach((im, j) => {
            doc.addPage("a4", "portrait");
            doc.setFontSize(9); doc.setFont(undefined, "bold"); doc.setTextColor(30);
            doc.text(`${f.libro} · ${fechaSin(f.x.fecha)} · Fact. ${f.x.nro || "s/n"} · ${String(f.nombre || "S/N").slice(0, 45)} · NIT ${f.x.nit || "—"} · Bs ${bs(f.x.monto)}${lista.length > 1 ? ` · pág. ${j + 1}/${lista.length}` : ""}`, M, 10);
            const maxW = PW - 2 * M, maxH = PH - 22;
            let w = maxW, h = (w * im.h) / im.w;
            if (h > maxH) { h = maxH; w = (h * im.w) / im.h; }
            doc.addImage(`data:image/jpeg;base64,${im.jpg.toString("base64")}`, "JPEG", M + (maxW - w) / 2, 14, w, h, undefined, "FAST");
        });
    });
    const total = doc.getNumberOfPages();
    for (let i = 1; i <= total; i++) {
        doc.setPage(i); doc.setFontSize(7); doc.setFont(undefined, "normal"); doc.setTextColor(150);
        doc.text(`Rubik Bolivia · ${etiqueta} · pág. ${i}/${total}`, M, doc.internal.pageSize.getHeight() - 5);
    }
    return { buf: Buffer.from(doc.output("arraybuffer")), paginas: total, facturas_con_foto: conFoto, compras_sin_foto: sinFoto };
}

// ------------------------------------------------------------------ armar y subir
function depsReales() {
    return {
        bajar: async (url) => {
            const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
            return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
        },
        paginasPdf: async (buf) => (await require("../pdf/paginas").renderizar(buf, { maxPaginas: 3, lado: 1500 })).paginas,
    };
}

async function paquete(almacen, b, deps = depsReales()) {
    const ms = meses(b || {});
    const incluir = ["excel", "pdf"].includes(b.incluir) ? b.incluir : "ambos";
    const clave = ms.length === 1 ? ms[0] : `${ms[0]}_a_${ms[ms.length - 1]}`;
    const etiqueta = ms.length === 1 ? nombreMes(ms[0]) : `${nombreMes(ms[0])} a ${nombreMes(ms[ms.length - 1])}`;
    const d = await datos(almacen, ms);
    const res = resumen(ms, d.compras, d.ventas);
    const huella = crypto.createHash("sha256").update(JSON.stringify([d.compras, d.ventas])).digest("hex").slice(0, 16);
    const salida = { periodo: etiqueta, resumen: res, observaciones: d.observaciones.length ? d.observaciones : undefined };
    if (!d.compras.length && !d.ventas.length) return Object.assign(salida, { aviso: `No hay compras ni ventas facturadas en ${etiqueta}.` });

    const previo = (await almacen.leer(`documentos_impuestos/${clave}`)) || {};
    const base = `Rubik_impuestos_${clave}`;
    const sub = async (nombre, buf, mime) => almacen.subirArchivo(`documentos/impuestos/${clave}/${nombre}`, buf, mime, { token: crypto.randomUUID() });
    const nuevo = {};
    if (incluir !== "pdf") {
        if (previo.huella === huella && previo.excel) salida.excel = previo.excel;
        else { const nombre = `${base}.xlsx`; salida.excel = { nombre, url: await sub(nombre, await excel(etiqueta, d, res), XLSX_MIME) }; nuevo.excel = salida.excel; }
    }
    if (incluir !== "excel") {
        if (previo.huella === huella && previo.pdf) salida.pdf = previo.pdf;
        else {
            const generado = new Date(almacen.ahora() - 4 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
            const p = await pdf(etiqueta, ms, d, res, deps, generado);
            const nombre = `${base}_con_facturas.pdf`;
            salida.pdf = { nombre, url: await sub(nombre, p.buf, "application/pdf"), paginas: p.paginas, mb: r2(p.buf.length / 1048576),
                facturas_escaneadas: p.facturas_con_foto, compras_sin_foto: p.compras_sin_foto };
            nuevo.pdf = salida.pdf;
        }
    }
    if (Object.keys(nuevo).length) {
        const guardar = Object.assign({}, previo.huella === huella ? previo : {}, nuevo, { huella, fecha: almacen.ahora() });
        await almacen.escribir(`documentos_impuestos/${clave}`, JSON.parse(JSON.stringify(guardar)));
    } else salida.reutilizado = true;
    return salida;
}

module.exports = { paquete, datos, resumen, meses, excel, pdf, RUTAS, ARCHIVOS, ErrorImpuestos };
