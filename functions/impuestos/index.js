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
 *   repetidas). PDF: resumen por mes, índice de TODAS las facturas con la página de cada una, libros de compras y
 *   ventas y, al final, cada factura: las que vinieron en PDF con sus páginas ORIGINALES (pdf-lib, copyPages); las fotos
 *   a página completa; un PDF protegido o dañado, como imagen página por página; y si tampoco, a las observaciones.
 * - No cambia ningún dato. Los archivos quedan en Storage (documentos/impuestos/…) con enlace de descarga. Si los datos
 *   del período no cambiaron, devuelve los mismos archivos al toque (documentos_impuestos/{periodo}): así un pedido que
 *   tardó (muchas fotos) se puede repetir sin esperar de nuevo.
 */
const crypto = require("crypto");

const RUTAS = [/^compras_facturadas$/, /^ingresos$/, /^documentos_impuestos\/[0-9_a-]+$/,
    /^compras$/,   // compras con comprobante pero sin datos de factura (no están en el crédito fiscal): van al anexo aparte
    /^compras\/[A-Za-z0-9_-]+\/comprobante$/];   // comprobante cargado en la compra y no copiado al crédito fiscal
const ARCHIVOS = [/^documentos\/impuestos\/[0-9_a-]+\/[A-Za-z0-9_.-]+\.(pdf|xlsx)$/];
const IMG_OK = /^https:\/\/(firebasestorage\.googleapis\.com|storage\.googleapis\.com)\//;
const MAX_ARCHIVO = 40 * 1024 * 1024;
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
    // sin comprobante en el crédito fiscal: se busca en la compra misma (compras/{id}/comprobante: {ruta, url} o url)
    await Promise.all(compras.filter((c) => !c.foto).map(async (c) => {
        const cid = ((cf || {})[c.id] || {}).compra_id;
        if (!cid || !/^[A-Za-z0-9_-]{1,64}$/.test(String(cid))) return;
        const k = await almacen.leer(`compras/${cid}/comprobante`).catch(() => null);
        const url = k && typeof k === "object" ? k.url : k;
        if (typeof url === "string" && /^https:\/\//.test(url)) c.foto = url;
    }));
    // Compras con COMPROBANTE cargado (foto o PDF) pero sin datos de factura: no están en compras_facturadas, así que no
    // suman crédito fiscal ni van al Excel SIAT; igual se ven en el PDF (anexo aparte) y en observaciones, para cargarles
    // los datos (caso real 10/12: las facturas PDF de noviembre no aparecían).
    const cmp = await almacen.leer("compras").catch(() => null);
    const conCredito = new Set(Object.keys(cf || {}).concat(Object.values(cf || {}).map((c) => c && c.compra_id).filter(Boolean).map(String)));
    const urlDe = (k) => { const u = k && typeof k === "object" ? k.url : k; return typeof u === "string" && /^https:\/\//.test(u) ? u : null; };
    const sinFactura = Object.entries(cmp || {}).filter(([id, c]) => c && typeof c === "object" && c.estado !== "anulada" && !conCredito.has(id)
        && en.has(mesDe(c.fecha)) && urlDe(c.comprobante))
        .map(([id, c]) => ({ id, fecha: String(c.fecha).slice(0, 10), nit: "", proveedor: String(c.proveedor_nombre || "").trim(), nro: "", cuf: "",
            monto: r2(c.total), concepto: String(c.nota || "").trim(), proyecto: c.proyecto && c.proyecto.nombre ? String(c.proyecto.nombre) : "", foto: urlDe(c.comprobante) }))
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
    sinFactura.forEach((c) => obs.push({ libro: "Compras", factura: quien(c),
        problema: "Compra con comprobante pero SIN datos de factura (NIT y número): no entra al Excel SIAT ni al crédito fiscal. Está en el PDF, en «Comprobantes sin datos de factura». Si es factura, cargale los datos." }));
    // diagnóstico (solo números, sin proveedores): dónde están los comprobantes PDF, por mes
    const esPdf = (u) => !!u && /\.pdf(\?|$)/i.test(decodeURIComponent(String(u)));
    const porMes = {};
    const sumar = (m, k) => { if (!m) return; (porMes[m] = porMes[m] || {})[k] = (porMes[m][k] || 0) + 1; };
    Object.values(cf || {}).forEach((c) => { if (c && esPdf(c.comprobante)) sumar(mesDe(c.fecha), vigente(c) ? "credito_pdf" : "credito_pdf_anulada"); });
    Object.entries(cmp || {}).forEach(([id, c]) => { if (c && esPdf(urlDe(c.comprobante))) sumar(mesDe(c.fecha), conCredito.has(id) ? "compra_pdf_con_factura" : c.estado === "anulada" ? "compra_pdf_anulada" : "compra_pdf_sin_factura"); });
    Object.values(ing || {}).forEach((v) => { if (v && v.is_facturado && esPdf(v.archivo || v.comprobante)) sumar(mesDe(v.fecha), vigente(v) ? "venta_pdf" : "venta_pdf_anulada"); });
    return { compras, ventas, sin_factura: sinFactura, observaciones: obs, diagnostico: porMes };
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
// Formato del PDF: entra en la huella del caché, así un mes ya generado con un formato viejo se vuelve a armar.
// 2 (10/12/2026): las facturas en PDF van con sus páginas ORIGINALES (pdf-lib), índice con todas las facturas.
const FORMATO = 3;   // 3: + compras con comprobante y sin datos de factura
const MAX_PAGINAS_RASTER = 20;

/**
 * Prepara el adjunto de una factura para el anexo (no cambia nada guardado):
 *   { estado: "pdf", bytes, paginas }        PDF copiable tal cual (páginas reales, nítidas)
 *   { estado: "imagenes", imgs, rasterizado } foto → JPEG; o PDF protegido/dañado pasado a imagen página por página
 *   { estado: "sin_adjunto" } | { estado: "no_se_pudo", pdf: bool, motivo }
 */
async function prepararFactura(url, deps) {
    if (!url) return { estado: "sin_adjunto" };
    const esPdfUrl = /\.pdf(\?|$)/i.test(decodeURIComponent(String(url)));
    if (!IMG_OK.test(url)) return { estado: "no_se_pudo", pdf: esPdfUrl, motivo: "el enlace no es del almacenamiento de la app" };
    let buf;
    try { buf = await deps.bajar(url); } catch (e) { return { estado: "no_se_pudo", pdf: esPdfUrl, motivo: "no se pudo descargar" }; }
    if (!buf || !buf.length) return { estado: "no_se_pudo", pdf: esPdfUrl, motivo: "no se pudo descargar" };
    const esPdf = buf.slice(0, 1024).toString("latin1").includes("%PDF-");
    if (buf.length > MAX_ARCHIVO) return { estado: "no_se_pudo", pdf: esPdf, motivo: `pesa ${r2(buf.length / 1048576)} MB (máx. ${MAX_ARCHIVO / 1048576} MB)` };
    if (esPdf) {
        try {
            const { PDFDocument } = require("pdf-lib");
            const src = await PDFDocument.load(buf, { updateMetadata: false });   // protegido → EncryptedPDFError
            if (!src.getPageCount()) throw new Error("sin páginas");
            const solo = await PDFDocument.create();
            (await solo.copyPages(src, src.getPageIndices())).forEach((pg) => solo.addPage(pg));
            const bytes = await solo.save();
            return { estado: "pdf", bytes, paginas: solo.getPageCount() };
        } catch (e) {
            console.warn("[impuestos] PDF no copiable, paso a imagen:", String(e.message).slice(0, 120));
            try {
                const pags = await deps.paginasPdf(buf);
                if (pags && pags.length) return { estado: "imagenes", rasterizado: true, imgs: pags.slice(0, MAX_PAGINAS_RASTER).map((p) => ({ jpg: p.jpg, w: p.ancho, h: p.alto })) };
            } catch (e2) { console.warn("[impuestos] PDF tampoco a imagen:", String(e2.message).slice(0, 120)); }
            return { estado: "no_se_pudo", pdf: true, motivo: /encrypt/i.test(e.message) ? "está protegido" : "está dañado" };
        }
    }
    try {
        const sharp = require("sharp");
        const { data, info } = await sharp(buf, { failOn: "none" }).rotate().resize({ width: 1500, height: 1500, fit: "inside", withoutEnlargement: true })
            .flatten({ background: "#ffffff" }).jpeg({ quality: 72, mozjpeg: true }).toBuffer({ resolveWithObject: true });
        return { estado: "imagenes", imgs: [{ jpg: data, w: info.width, h: info.height }] };
    } catch (e) { return { estado: "no_se_pudo", pdf: false, motivo: "la imagen está dañada" }; }
}

/** De a varias a la vez (muchas fotos en un mes). */
async function enParalelo(lista, n, fn) {
    const out = new Array(lista.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => { while (i < lista.length) { const k = i++; out[k] = await fn(lista[k], k); } }));
    return out;
}

const paginasDe = (a) => (a.estado === "pdf" ? a.paginas : a.estado === "imagenes" ? a.imgs.length : 0);
// pdf-lib escribe con Helvetica (WinAnsi): fuera de eso, el carácter se cambia
const winAnsi = (t) => String(t || "").replace(/[−–]/g, "-").replace(/[^\x20-\x7E -ÿ—·…]/g, "?");

/** Las primeras páginas (jsPDF): resumen, observaciones, ÍNDICE de todas las facturas con su página, y los libros. */
function frente(etiqueta, ms, d, res, generado, todas, paginaDe) {
    const { jsPDF } = require("jspdf");
    require("jspdf-autotable").applyPlugin(jsPDF);
    const doc = new jsPDF({ compress: true });
    const PW = doc.internal.pageSize.getWidth(), M = 12;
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
    doc.text(doc.splitTextToSize(`${t.facturas_compra} facturas de compra y ${t.facturas_venta} de venta. Saldo IVA positivo = a pagar; negativo = a favor. Orientativo: el contador aplica saldos a favor anteriores, actualización y compensación IUE–IT. Las facturas están al final, en el orden del índice (las que vinieron en PDF, con sus páginas originales).`, PW - 2 * M), M, y);
    y += 10;
    if (d.observaciones.length) {
        doc.setFontSize(10); doc.setFont(undefined, "bold"); doc.setTextColor(200, 60, 30); doc.text(`Para revisar (${d.observaciones.length})`, M, y);
        doc.autoTable({ startY: y + 2, head: [["Libro", "Factura", "Qué revisar"]], body: d.observaciones.map((o) => [o.libro, o.factura, o.problema]),
            styles: { fontSize: 7.5, cellPadding: 1.6 }, headStyles: { fillColor: [200, 90, 40] }, columnStyles: { 0: { cellWidth: 16 }, 1: { cellWidth: 80 } }, margin: { left: M, right: M } });
    }

    // ÍNDICE: todas las facturas del período, con o sin adjunto, y la página donde está cada una
    doc.addPage("a4", "portrait");
    titulo("Índice de facturas", 14);
    const lugar = (k) => {
        const a = todas[k].adjunto;
        if (a.estado === "sin_adjunto") return "sin adjunto";
        if (a.estado === "no_se_pudo") return "no se pudo incluir";
        const p = paginaDe[k], n = paginasDe(a);
        return n > 1 ? `págs. ${p}–${p + n - 1}` : `pág. ${p}`;
    };
    const filasIndice = (libro) => todas.map((f, k) => ({ f, k })).filter(({ f }) => f.libro === libro)
        .map(({ f, k }, i) => [i + 1, fechaSin(f.x.fecha), f.x.nro || "s/n", String(f.nombre || "S/N").slice(0, 45), f.x.nit || "—", bs(f.x.monto),
            f.adjunto.estado === "pdf" ? "PDF original" : f.adjunto.rasterizado ? "PDF (como imagen)" : f.adjunto.estado === "imagenes" ? "foto" : "—", lugar(k)]);
    const tablaIndice = (libro, sy, color) => {
        const filas = filasIndice(libro);
        const suma = todas.filter((f) => f.libro === libro).reduce((s, f) => s + f.x.monto, 0);
        doc.autoTable({ startY: sy, head: [["N°", "Fecha", "N° fact.", libro === "VENTA" ? "Cliente" : "Proveedor", "NIT", "Importe", "Adjunto", "Dónde está"]],
            body: filas.length ? filas.concat([[{ content: `TOTAL ${libro === "COMPRA" ? "COMPRAS" : libro === "VENTA" ? "VENTAS" : "SIN DATOS DE FACTURA"} (${filas.length})`, colSpan: 5, styles: { fontStyle: "bold", halign: "right" } }, { content: bs(suma), styles: { fontStyle: "bold" } }, "", ""]])
                : [[{ content: libro === "COMPRA" ? "Sin compras facturadas." : "Sin ventas facturadas.", colSpan: 8 }]],
            styles: { fontSize: 7.5, cellPadding: 1.5 }, headStyles: { fillColor: color }, columnStyles: { 5: { halign: "right" } }, margin: { left: M, right: M } });
        return doc.lastAutoTable.finalY;
    };
    doc.setFontSize(10); doc.setFont(undefined, "bold"); doc.text("Compras", M, 21);
    let yi = tablaIndice("COMPRA", 23, [120, 60, 190]) + 8;
    if (yi > doc.internal.pageSize.getHeight() - 30) { doc.addPage("a4", "portrait"); yi = 14; }
    if (todas.some((f) => f.libro === "COMPRA SIN DATOS DE FACTURA")) {
        doc.setFontSize(10); doc.setFont(undefined, "bold"); doc.setTextColor(200, 90, 40);
        doc.text("Comprobantes de compra sin datos de factura (no suman crédito fiscal: cargales NIT y número)", M, yi);
        yi = tablaIndice("COMPRA SIN DATOS DE FACTURA", yi + 2, [200, 90, 40]) + 8;
        if (yi > doc.internal.pageSize.getHeight() - 30) { doc.addPage("a4", "portrait"); yi = 14; }
    }
    doc.setFontSize(10); doc.setFont(undefined, "bold"); doc.setTextColor(30); doc.text("Ventas", M, yi);
    tablaIndice("VENTA", yi + 2, [0, 90, 200]);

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
    return { buf: doc.output("arraybuffer"), paginas: doc.getNumberOfPages() };
}

/** Facturas del período en el orden del anexo (compras y después ventas) con su adjunto ya preparado. */
async function prepararAnexo(d, deps) {
    const todas = d.compras.map((c) => ({ libro: "COMPRA", x: c, nombre: c.proveedor }))
        .concat((d.sin_factura || []).map((c) => ({ libro: "COMPRA SIN DATOS DE FACTURA", x: c, nombre: c.proveedor })))
        .concat(d.ventas.map((v) => ({ libro: "VENTA", x: v, nombre: v.cliente })));
    const adj = await enParalelo(todas, 6, (f) => prepararFactura(f.x.foto, deps));
    todas.forEach((f, k) => { f.adjunto = adj[k]; });
    const obs = [];
    todas.forEach((f) => {
        const a = f.adjunto, libro = f.libro === "VENTA" ? "Ventas" : "Compras";
        const datosF = `${f.nombre || "sin nombre"}, ${fechaSin(f.x.fecha)}, Bs ${f.x.monto}${f.x.nro ? `, fact. ${f.x.nro}` : ""}`;
        if (a.estado === "no_se_pudo") obs.push({ libro, factura: `${f.x.fecha} · fact. ${f.x.nro || "s/n"} · ${f.nombre || "sin nombre"} · Bs ${f.x.monto}`,
            problema: `${a.pdf ? "Factura en PDF" : "Factura escaneada"} que no se pudo incluir: ${datosF} (${a.motivo}).` });
        else if (a.rasterizado) obs.push({ libro, factura: `${f.x.fecha} · fact. ${f.x.nro || "s/n"} · ${f.nombre || "sin nombre"} · Bs ${f.x.monto}`,
            problema: `El PDF de la factura está protegido o dañado: va como imagen (${datosF}).` });
    });
    return { todas, observaciones: obs };
}

async function pdf(etiqueta, ms, d, res, deps, generado, anexo) {
    const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
    const { todas } = anexo || await prepararAnexo(d, deps);
    // el índice dice en qué página está cada factura: se arma el frente, se cuentan sus páginas y se vuelve a armar
    let paginaDe = todas.map(() => 0), fr;
    for (let intento = 0; intento < 4; intento++) {
        let p = (fr ? fr.paginas : 2) + 1;
        const nuevo = todas.map((f) => { const n = paginasDe(f.adjunto); const ini = p; p += n; return n ? ini : 0; });
        const iguales = fr && nuevo.every((x, k) => x === paginaDe[k]);
        paginaDe = nuevo;
        if (iguales) break;
        fr = frente(etiqueta, ms, d, res, generado, todas, paginaDe);
    }
    const out = await PDFDocument.create();
    const font = await out.embedFont(StandardFonts.Helvetica), negrita = await out.embedFont(StandardFonts.HelveticaBold);
    const frenteDoc = await PDFDocument.load(fr.buf);
    (await out.copyPages(frenteDoc, frenteDoc.getPageIndices())).forEach((pg) => out.addPage(pg));
    const etiq = (f, j, n) => winAnsi(`${f.libro} · ${fechaSin(f.x.fecha)} · Fact. ${f.x.nro || "s/n"} · ${String(f.nombre || "S/N").slice(0, 45)} · NIT ${f.x.nit || "—"} · Bs ${r2(f.x.monto).toFixed(2)}${n > 1 ? ` · pág. ${j + 1}/${n}` : ""}`);
    let conAdjunto = 0, pdfOriginales = 0, sinFoto = 0, noIncluidas = 0;
    for (const f of todas) {
        const a = f.adjunto;
        if (a.estado === "sin_adjunto") { if (f.libro !== "VENTA") sinFoto++; continue; }
        if (a.estado === "no_se_pudo") { noIncluidas++; continue; }
        conAdjunto++;
        if (a.estado === "pdf") {
            pdfOriginales++;
            const src = await PDFDocument.load(a.bytes);
            const pags = await out.copyPages(src, src.getPageIndices());
            pags.forEach((pg, j) => {
                out.addPage(pg);
                // una etiqueta chica arriba, en el margen: la página original queda como vino
                const { width, height } = pg.getSize();
                const txt = etiq(f, j, pags.length), tam = 6.5;
                const ancho = Math.min(width - 8, negrita.widthOfTextAtSize(txt, tam) + 6);
                pg.drawRectangle({ x: 4, y: height - 12, width: ancho, height: 10, color: rgb(1, 1, 1), opacity: 0.85 });
                pg.drawText(txt, { x: 7, y: height - 9.5, size: tam, font: negrita, color: rgb(0.1, 0.1, 0.1), maxWidth: width - 14 });
            });
            continue;
        }
        for (const [j, im] of a.imgs.entries()) {
            const pg = out.addPage([595.28, 841.89]);
            const W = 595.28, H = 841.89, M = 34;
            pg.drawText(etiq(f, j, a.imgs.length), { x: M, y: H - 28, size: 8.5, font: negrita, color: rgb(0.12, 0.12, 0.12), maxWidth: W - 2 * M });
            const img = await out.embedJpg(im.jpg);
            const maxW = W - 2 * M, maxH = H - 40 - 30;
            let w = maxW, h = (w * im.h) / im.w;
            if (h > maxH) { h = maxH; w = (h * im.w) / im.h; }
            pg.drawImage(img, { x: M + (maxW - w) / 2, y: H - 40 - h, width: w, height: h });
        }
    }
    const total = out.getPageCount();
    out.getPages().forEach((pg, i) => {
        pg.drawText(winAnsi(`Rubik Bolivia · ${etiqueta} · pág. ${i + 1}/${total}`), { x: 8, y: 5, size: 6, font, color: rgb(0.55, 0.55, 0.55) });
    });
    const buf = Buffer.from(await out.save());
    return { buf, paginas: total, facturas_con_foto: conAdjunto, facturas_pdf_originales: pdfOriginales, compras_sin_foto: sinFoto, no_incluidas: noIncluidas, pagina_de: paginaDe, frente: fr.paginas };
}

// ------------------------------------------------------------------ armar y subir
function depsReales() {
    return {
        bajar: async (url) => {
            const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60000) });
            return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
        },
        paginasPdf: async (buf) => (await require("../pdf/paginas").renderizar(buf, { maxPaginas: MAX_PAGINAS_RASTER, lado: 1500 })).paginas,
    };
}

async function paquete(almacen, b, deps = depsReales()) {
    const ms = meses(b || {});
    const incluir = ["excel", "pdf"].includes(b.incluir) ? b.incluir : "ambos";
    const clave = ms.length === 1 ? ms[0] : `${ms[0]}_a_${ms[ms.length - 1]}`;
    const etiqueta = ms.length === 1 ? nombreMes(ms[0]) : `${nombreMes(ms[0])} a ${nombreMes(ms[ms.length - 1])}`;
    const d = await datos(almacen, ms);
    const res = resumen(ms, d.compras, d.ventas);
    const huella = crypto.createHash("sha256").update(JSON.stringify([FORMATO, d.compras, d.sin_factura, d.ventas])).digest("hex").slice(0, 16);
    const salida = { periodo: etiqueta, resumen: res, observaciones: d.observaciones.length ? d.observaciones : undefined };
    if (!d.compras.length && !d.ventas.length && !d.sin_factura.length) return Object.assign(salida, { aviso: `No hay compras ni ventas facturadas en ${etiqueta}.` });

    // forzar: se rearma aunque nada haya cambiado (la huella ya cambia sola con cualquier factura, compra, venta o adjunto)
    const previo = b.forzar === true ? {} : ((await almacen.leer(`documentos_impuestos/${clave}`)) || {});
    const base = `Rubik_impuestos_${clave}`;
    const sub = async (nombre, buf, mime) => almacen.subirArchivo(`documentos/impuestos/${clave}/${nombre}`, buf, mime, { token: crypto.randomUUID() });
    const nuevo = {};
    // el PDF primero: las facturas que no se pudieron incluir van a las observaciones (también del Excel)
    if (incluir !== "excel") {
        if (previo.huella === huella && previo.pdf) { salida.pdf = previo.pdf; if (previo.obs_anexo) d.observaciones.push(...previo.obs_anexo); }
        else {
            const generado = new Date(almacen.ahora() - 4 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
            const anexo = await prepararAnexo(d, deps);
            d.observaciones.push(...anexo.observaciones);
            const p = await pdf(etiqueta, ms, d, res, deps, generado, anexo);
            const nombre = `${base}_con_facturas.pdf`;
            salida.pdf = { nombre, url: await sub(nombre, p.buf, "application/pdf"), paginas: p.paginas, mb: r2(p.buf.length / 1048576),
                facturas_escaneadas: p.facturas_con_foto, facturas_pdf_originales: p.facturas_pdf_originales, compras_sin_foto: p.compras_sin_foto,
                ...(p.no_incluidas ? { facturas_no_incluidas: p.no_incluidas } : {}) };
            nuevo.pdf = salida.pdf;
            nuevo.obs_anexo = anexo.observaciones;
        }
    }
    if (incluir !== "pdf") {
        if (previo.huella === huella && previo.excel && !nuevo.pdf) salida.excel = previo.excel;
        else { const nombre = `${base}.xlsx`; salida.excel = { nombre, url: await sub(nombre, await excel(etiqueta, d, res), XLSX_MIME) }; nuevo.excel = salida.excel; }
    }
    if (d.observaciones.length) salida.observaciones = d.observaciones;
    // para diagnosticar desde los logs (sin datos de proveedores): qué tipo de adjunto tuvo cada factura
    console.log(JSON.stringify({ impuestos: clave, incluir, reutilizado: !Object.keys(nuevo).length, compras: d.compras.length, ventas: d.ventas.length,
        compras_con_adjunto: d.compras.filter((c) => c.foto).length, compras_sin_datos_factura: d.sin_factura.length, pdf_por_mes: d.diagnostico, compras_adjunto_pdf: d.compras.filter((c) => c.foto && /\.pdf(\?|$)/i.test(decodeURIComponent(c.foto))).length,
        pdf: salida.pdf ? { paginas: salida.pdf.paginas, originales: salida.pdf.facturas_pdf_originales, con_adjunto: salida.pdf.facturas_escaneadas, no_incluidas: salida.pdf.facturas_no_incluidas || 0 } : null }));
    if (Object.keys(nuevo).length) {
        const guardar = Object.assign({}, previo.huella === huella ? previo : {}, nuevo, { huella, fecha: almacen.ahora() });
        await almacen.escribir(`documentos_impuestos/${clave}`, JSON.parse(JSON.stringify(guardar)));
    } else salida.reutilizado = true;
    return salida;
}

module.exports = { paquete, datos, resumen, meses, excel, pdf, prepararFactura, prepararAnexo, FORMATO, RUTAS, ARCHIVOS, ErrorImpuestos };
