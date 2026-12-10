// Pruebas de functions/impuestos (Excel RCV + PDF con facturas) con un mes INVENTADO. Uso: cd tools/impuestos && npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
const require = createRequire(import.meta.url);
const IMP = require('../../functions/impuestos/index.js');
const H = require('../../functions/mcp/herramientas.js');
const M = require('../../functions/mcp/index.js');
const { crearAlmacenMemoria } = require('../agente/almacen-memoria.cjs');
const sharp = require('../../functions/node_modules/sharp');
const { jsPDF } = require('../../functions/node_modules/jspdf');
const ExcelJS = require('../../functions/node_modules/exceljs');

const FOTO = 'https://firebasestorage.googleapis.com/v0/b/x/o/compras%2F2026-11%2Fa.jpg?alt=media&token=t';
const FOTO_PDF = 'https://firebasestorage.googleapis.com/v0/b/x/o/compras%2F2026-11%2Fb.pdf?alt=media&token=t';
const png = await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#e8e8ff' } }).png().toBuffer();
const pdfDoc = new jsPDF(); pdfDoc.text('Factura en PDF', 20, 20); pdfDoc.addPage(); pdfDoc.text('pag 2', 20, 20);
const pdfBuf = Buffer.from(pdfDoc.output('arraybuffer'));
// compra grande con factura en PDF de 3 páginas (texto real: tiene que llegar NÍTIDO, no como captura)
const { PDFDocument, StandardFonts } = require('../../functions/node_modules/pdf-lib');
const grandeDoc = await PDFDocument.create();
const fuente = await grandeDoc.embedFont(StandardFonts.Helvetica);
for (let i = 1; i <= 3; i++) grandeDoc.addPage([612, 792]).drawText(`FACTURA GRANDE MELAMINAS pag ${i}`, { x: 60, y: 700, size: 18, font: fuente });
const grandeBuf = Buffer.from(await grandeDoc.save());
// protegido: el trailer pide /Encrypt (pdf-lib no lo copia) → se pasa a imagen página por página
const clasico = Buffer.from(await grandeDoc.save({ useObjectStreams: false })).toString('latin1');
assert.ok(/trailer\s*<</.test(clasico));
const protegidoBuf = Buffer.from(clasico.replace(/trailer\s*<</, (m) => `${m}\n/Encrypt << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >>\n`), 'latin1');
const danadoBuf = Buffer.from('%PDF-1.7\nesto no es un pdf de verdad\n%%EOF');
const URL = (n) => `https://firebasestorage.googleapis.com/v0/b/x/o/compras%2F2026-11%2F${n}?alt=media&token=t`;
const GRANDE = URL('grande.pdf'), PROTEGIDO = URL('protegido.pdf'), DANADO = URL('danado.pdf');
const bajadas = [];
const deps = {
    bajar: async (u) => { bajadas.push(u); return { [FOTO]: png, [FOTO_PDF]: pdfBuf, [GRANDE]: grandeBuf, [PROTEGIDO]: protegidoBuf, [DANADO]: danadoBuf }[u] || null; },
    paginasPdf: async (buf) => {
        if (buf.equals(danadoBuf)) throw new Error('Invalid PDF structure');
        if (buf.equals(protegidoBuf)) { const jpg = await sharp(png).jpeg().toBuffer(); return [{ jpg, ancho: 900, alto: 1200 }, { jpg, ancho: 900, alto: 1200 }]; }
        return (await require('../../functions/pdf/paginas.js').renderizar(buf, { maxPaginas: 3, lado: 800 })).paginas;
    },
};
const datos = () => ({
    compras_facturadas: {
        c1: { nit: '1020304050', proveedor: 'Maderas SRL', nro_factura: '123', cuf: 'ABC123', monto: 1000, fecha: '2026-11-05', comprobante: FOTO, compra_id: 'k1', proyecto: 'Stand X' },
        c2: { nit: '1020304050', proveedor: 'Maderas SRL', nro_factura: '123', cuf: '', monto: 250.555, fecha: '2026-11-20', comprobante: null },   // repetida, sin CUF, sin foto
        c3: { nit: '777', proveedor: 'Ferretería', nro_factura: '9', cuf: 'Z', monto: 300, fecha: '2026-11-21', comprobante: FOTO_PDF, origen: 'rendicion' },
        c4: { nit: '1020304050', proveedor: 'Anulada', nro_factura: '55', monto: 999, fecha: '2026-11-10', anulada: true },
        c5: { nit: '1020304050', proveedor: 'Otro mes', nro_factura: '56', monto: 50, fecha: '2026-10-30' },
        c6: { nit: '3344556', proveedor: 'Melaminas Grandes SA', nro_factura: '801', cuf: 'CUFG', monto: 45000, fecha: '2026-11-25', comprobante: GRANDE, compra_id: 'k6' },
        c7: { nit: '3344557', proveedor: 'Vidrios Protegidos', nro_factura: '802', cuf: 'CUFP', monto: 12000.4, fecha: '2026-11-26', comprobante: PROTEGIDO, compra_id: 'k7' },
        c8: { nit: '3344558', proveedor: 'Aluminio Dañado', nro_factura: '803', cuf: 'CUFD', monto: 8000, fecha: '2026-11-27', comprobante: DANADO, compra_id: 'k8' },
    },
    ingresos: {
        v1: { is_facturado: true, nro_factura: '15', nit: '4455667', cliente_rs: 'CBN SA', cuf: 'CUFV1', monto: 11600, fecha: '2026-11-12', proyecto: 'Stand X', estado_cobro: 'cobrado' },
        v2: { is_facturado: true, nro_factura: '16', nit: '', cliente_rs: '', cuf: '', monto: 500, fecha: '2026-11-28', archivo: FOTO },
        v3: { is_facturado: false, monto: 10000, fecha: '2026-11-01' },   // cobro sin factura: no va
        v4: { is_facturado: true, nro_factura: '17', monto: 300, fecha: '2026-11-15', anulada: true },
    },
});
let n = 0, ok = 0;
const prueba = async (nom, fn) => { n++; try { await fn(); ok++; console.log('ok  ', nom); } catch (e) { console.log('FALLA', nom, '\n', e); process.exitCode = 1; } };
const nuevo = () => crearAlmacenMemoria(datos(), M.RUTAS_MCP || [/./], M.ARCHIVOS_MCP || [/./]);

await prueba('datos: solo el período, sin anuladas ni ventas sin factura; observaciones', async () => {
    const d = await IMP.datos(nuevo(), IMP.meses({ mes: '2026-11' }));
    assert.deepEqual(d.compras.map((c) => c.id), ['c1', 'c2', 'c3', 'c6', 'c7', 'c8']);
    assert.deepEqual(d.ventas.map((v) => v.id), ['v1', 'v2']);
    assert.equal(d.compras[1].monto, 250.56, '2 decimales');
    const t = d.observaciones.map((o) => o.problema).join(' | ');
    assert.match(t, /Sin código de autorización/); assert.match(t, /Repetida/); assert.match(t, /Sin foto/); assert.match(t, /NIT del proveedor/); assert.match(t, /Sin NIT\/CI/);
});

await prueba('resumen: débito, IT, crédito y saldo IVA a 2 decimales', async () => {
    const d = await IMP.datos(nuevo(), ['2026-11']);
    const r = IMP.resumen(['2026-11'], d.compras, d.ventas);
    assert.equal(r.total.ventas, 12100); assert.equal(r.total.debito_fiscal, 1573); assert.equal(r.total.it, 363);
    assert.equal(r.total.compras, 66550.96); assert.equal(r.total.credito_fiscal, 8651.62); assert.equal(r.total.saldo_iva, -7078.62);
});

await prueba('meses: valida y limita a 12', async () => {
    assert.deepEqual(IMP.meses({ desde: '2026-11', hasta: '2027-01' }), ['2026-11', '2026-12', '2027-01']);
    assert.throws(() => IMP.meses({}), /mes/); assert.throws(() => IMP.meses({ desde: '2025-01', hasta: '2026-06' }), /12 meses/);
});

let res;
await prueba('paquete: Excel SIAT + PDF con las facturas en PDF ORIGINALES, índice con todas y su página; no cambia datos', async () => {
    const al = nuevo();
    const antes = JSON.stringify(al.datos.compras_facturadas) + JSON.stringify(al.datos.ingresos);
    // un PDF viejo en caché (formato 1, misma data): se tiene que volver a armar
    al.datos.documentos_impuestos = { '2026-11': { huella: 'viejo', pdf: { nombre: 'viejo.pdf', url: 'https://viejo' }, excel: { nombre: 'viejo.xlsx', url: 'https://viejo' } } };
    res = await IMP.paquete(al, { mes: '2026-11' }, deps);
    assert.equal(JSON.stringify(al.datos.compras_facturadas) + JSON.stringify(al.datos.ingresos), antes, 'no toca compras ni ventas');
    assert.equal(res.reutilizado, undefined); assert.notEqual(res.pdf.url, 'https://viejo', 'el caché viejo no sirve');
    assert.match(res.excel.url, /^https:\/\//); assert.match(res.pdf.url, /^https:\/\//);
    assert.equal(res.pdf.facturas_pdf_originales, 2, 'el PDF de 2 páginas y el de la compra grande, con sus páginas reales');
    assert.equal(res.pdf.facturas_escaneadas, 5, 'foto c1, PDF c3, grande c6, protegido c7 (como imagen), foto venta v2');
    assert.equal(res.pdf.compras_sin_foto, 1); assert.equal(res.pdf.facturas_no_incluidas, 1);
    const obs = res.observaciones.map((o) => o.problema).join(' | ');
    assert.match(obs, /Factura en PDF que no se pudo incluir: Aluminio Dañado, 27\/11\/2026, Bs 8000, fact\. 803 \(está dañado\)/);
    assert.match(obs, /protegido o dañado: va como imagen \(Vidrios Protegidos/);

    const pdfBufOut = [...al.archivos.values()].find((f) => /pdf/.test(f.mime)).buf;
    const out = await PDFDocument.load(pdfBufOut);
    const { renderizar } = require('../../functions/pdf/paginas.js');
    const pags = (await renderizar(pdfBufOut, { maxPaginas: 40, lado: 300 })).paginas;
    assert.equal(out.getPageCount(), res.pdf.paginas);
    const fr = pags.findIndex((p) => /Grande|GRANDE|Melaminas/.test(p.texto) && /FACTURA GRANDE/.test(p.texto));
    // el índice: TODAS las compras (con y sin adjunto) y la página de cada una
    const indice = pags.filter((p) => /Índice de facturas|Dónde está/.test(p.texto)).map((p) => p.texto).join(' ');
    for (const nom of ['Maderas SRL', 'Ferretería', 'Melaminas Grandes SA', 'Vidrios Protegidos', 'Aluminio Dañado']) assert.ok(indice.includes(nom), `índice: ${nom}`);
    assert.match(indice, /sin adjunto/); assert.match(indice, /no se pudo incluir/);
    assert.match(indice, /TOTAL COMPRAS \(6\)\s+66\.550,96/, 'el total del índice cuadra');
    const m = /Melaminas Grandes SA.*?págs\. (\d+)–(\d+)/.exec(indice);
    assert.ok(m, 'la compra grande dice en qué páginas está');
    for (let pg = Number(m[1]), k = 1; pg <= Number(m[2]); pg++, k++) assert.match(pags[pg - 1].texto, new RegExp(`FACTURA GRANDE MELAMINAS pag ${k}`), `pág. ${pg}: la página ORIGINAL (texto real, no captura)`);
    assert.ok(fr >= 0);
    const mP = /Ferretería.*?págs\. (\d+)–(\d+)/.exec(indice);
    assert.match(pags[Number(mP[1]) - 1].texto, /Factura en PDF/, 'el PDF de jsPDF también va original');
    assert.equal(pags.at(-1).texto.includes('pág. ' + res.pdf.paginas + '/' + res.pdf.paginas), true, 'numeradas');

    // la suma de compras cuadra con el Excel SIAT
    const xls = [...al.archivos.values()].find((f) => /spreadsheet/.test(f.mime));
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(xls.buf);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Resumen', 'Compras_SIAT', 'Ventas_SIAT', 'Detalle', 'Observaciones']);
    const c = wb.getWorksheet('Compras_SIAT');
    assert.equal(c.rowCount, 7); assert.equal(c.getRow(1).getCell(4).value, 'CODIGO DE AUTORIZACION');
    let suma = 0; for (let k = 2; k <= c.rowCount; k++) suma += c.getRow(k).getCell(8).value;
    assert.equal(Math.round(suma * 100) / 100, res.resumen.total.compras, 'Excel SIAT = total de compras');
    assert.equal(res.resumen.total.compras, 66550.96);
    assert.equal(c.getRow(3).getCell(8).value, 250.56); assert.equal(c.getRow(3).getCell(20).value, 32.57, 'crédito fiscal redondeado');
    assert.equal(c.getRow(2).getCell(7).value, '05/11/2026');
    assert.equal(wb.getWorksheet('Ventas_SIAT').rowCount, 3);
    const obsXls = []; wb.getWorksheet('Observaciones').eachRow((r) => obsXls.push(String(r.getCell(3).value)));
    assert.ok(obsXls.some((t) => /Factura en PDF que no se pudo incluir: Aluminio Dañado/.test(t)), 'también en el Excel');
    mkdirSync('salida', { recursive: true });
    writeFileSync('salida/prueba.xlsx', xls.buf); writeFileSync('salida/prueba.pdf', pdfBufOut);
    // repetir sin cambios: mismos archivos, sin volver a bajar las facturas, con las mismas observaciones
    const nb = bajadas.length;
    const otra = await IMP.paquete(al, { mes: '2026-11' }, deps);
    assert.equal(otra.reutilizado, true); assert.equal(otra.pdf.url, res.pdf.url); assert.equal(bajadas.length, nb);
    assert.match(otra.observaciones.map((o) => o.problema).join(' | '), /Factura en PDF que no se pudo incluir/);
    // si cambia un dato, se arma de nuevo
    al.datos.compras_facturadas.c3.monto = 301;
    const tercera = await IMP.paquete(al, { mes: '2026-11', incluir: 'excel' }, deps);
    assert.notEqual(tercera.excel.url, res.excel.url); assert.equal(tercera.pdf, undefined);
});

await prueba('conector: paquete_contador es de solo lectura (Kay la puede usar) y valida el mes', async () => {
    const def = H.definiciones().find((d) => d.name === 'paquete_contador');
    assert.ok(def); assert.equal(def.annotations.readOnlyHint, true);
    const al = nuevo();
    const r = await H.llamar(al, 'renzo', 'paquete_contador', { mes: 'noviembre' });
    assert.equal(r.isError, true); assert.match(r.content[0].text, /AAAA-MM/);
    const vacio = JSON.parse((await H.llamar(al, 'renzo', 'paquete_contador', { mes: '2025-01' })).content[0].text);
    assert.match(vacio.aviso, /No hay compras ni ventas/);
});

await prueba('comprobante cargado en la compra (no copiado al crédito fiscal), adjunto nuevo y forzar', async () => {
    const al = nuevo();
    // como las facturas 86/87: el crédito fiscal sin comprobante, pero la compra lo tiene
    al.datos.compras_facturadas.c9 = { nit: '3528402011', proveedor: 'Acero SRL', nro_factura: '86', cuf: 'C86', monto: 29390, fecha: '2026-11-29', comprobante: null, compra_id: 'k9' };
    al.datos.compras = { k9: { comprobante: { ruta: 'compras/2026-11/k9.pdf', url: GRANDE } } };
    const d = await IMP.datos(al, ['2026-11']);
    assert.equal(d.compras.find((c) => c.id === 'c9').foto, GRANDE);
    assert.ok(!d.observaciones.some((o) => /fact\. 86/.test(o.factura) && /Sin foto/.test(o.problema)));
    const a = await IMP.paquete(al, { mes: '2026-11', incluir: 'pdf' }, deps);
    assert.equal(a.pdf.facturas_pdf_originales, 3, 'la de la rendición, la grande y la 86: con sus páginas originales');
    // se carga un adjunto que faltaba (c2): la huella cambia y se rearma
    al.datos.compras_facturadas.c2.comprobante = FOTO;
    const b = await IMP.paquete(al, { mes: '2026-11', incluir: 'pdf' }, deps);
    assert.ok(!b.reutilizado); assert.notEqual(b.pdf.url, a.pdf.url);
    // sin cambios se reutiliza; con forzar se rearma igual
    assert.equal((await IMP.paquete(al, { mes: '2026-11', incluir: 'pdf' }, deps)).reutilizado, true);
    const f = await IMP.paquete(al, { mes: '2026-11', incluir: 'pdf', forzar: true }, deps);
    assert.ok(!f.reutilizado); assert.notEqual(f.pdf.url, b.pdf.url);
    const def = H.definiciones().find((x) => x.name === 'paquete_contador');
    assert.equal(def.inputSchema.properties.forzar.type, 'boolean');
});

await prueba('compra con comprobante PDF y SIN datos de factura: va al PDF (anexo aparte) y a observaciones, no al SIAT', async () => {
    const al = nuevo();
    al.datos.compras = {
        k20: { fecha: '2026-11-18', total: 52000, proveedor_nombre: 'Estructuras Grandes', estado: 'registrada', factura: null, comprobante: { ruta: 'compras/2026-11/k20.pdf', url: GRANDE }, proyecto: { nombre: 'Feria' } },
        k21: { fecha: '2026-11-19', total: 10, proveedor_nombre: 'Anulada', estado: 'anulada', comprobante: { url: GRANDE } },
        k22: { fecha: '2026-10-19', total: 10, proveedor_nombre: 'Octubre', estado: 'registrada', comprobante: { url: GRANDE } },
        k1: { fecha: '2026-11-05', total: 1000, comprobante: { url: FOTO } },   // ya está en el crédito fiscal (c1.compra_id)
    };
    const antes = JSON.stringify(al.datos);
    const d = await IMP.datos(al, ['2026-11']);
    assert.deepEqual(d.sin_factura.map((c) => c.id), ['k20']);
    assert.equal(d.diagnostico['2026-11'].compra_pdf_sin_factura, 1);
    assert.match(d.observaciones.map((o) => o.problema).join(' | '), /SIN datos de factura/);
    const r = await IMP.paquete(al, { mes: '2026-11' }, deps);
    assert.equal(r.resumen.total.compras, 66550.96, 'no suma al crédito fiscal');
    const pdfOut = [...al.archivos.values()].filter((f) => /pdf/.test(f.mime)).pop().buf;
    const pags = (await require('../../functions/pdf/paginas.js').renderizar(pdfOut, { maxPaginas: 40, lado: 300 })).paginas;
    const indice = pags.filter((p) => /Dónde está/.test(p.texto)).map((p) => p.texto).join(' ');
    const m = /Estructuras Grandes.*?págs\. (\d+)–(\d+)/.exec(indice);
    assert.ok(m, 'en el índice, con sus páginas');
    assert.match(pags[Number(m[1]) - 1].texto, /FACTURA GRANDE MELAMINAS pag 1/, 'el PDF original');
    const xls = [...al.archivos.values()].find((f) => /spreadsheet/.test(f.mime));
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(xls.buf);
    assert.equal(wb.getWorksheet('Compras_SIAT').rowCount, 7, 'el SIAT no cambia');
    delete al.datos.documentos_impuestos;
    const despues = JSON.parse(JSON.stringify(al.datos)); delete despues.documentos_impuestos;
    assert.equal(JSON.stringify(despues), antes, 'solo lectura');
});

console.log(`\n${ok}/${n} pruebas OK`);
