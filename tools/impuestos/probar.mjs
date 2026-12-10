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
const bajadas = [];
const deps = {
    bajar: async (u) => { bajadas.push(u); return u === FOTO ? png : u === FOTO_PDF ? pdfBuf : null; },
    paginasPdf: async (buf) => (await require('../../functions/pdf/paginas.js').renderizar(buf, { maxPaginas: 3, lado: 800 })).paginas,
};
const datos = () => ({
    compras_facturadas: {
        c1: { nit: '1020304050', proveedor: 'Maderas SRL', nro_factura: '123', cuf: 'ABC123', monto: 1000, fecha: '2026-11-05', comprobante: FOTO, compra_id: 'k1', proyecto: 'Stand X' },
        c2: { nit: '1020304050', proveedor: 'Maderas SRL', nro_factura: '123', cuf: '', monto: 250.555, fecha: '2026-11-20', comprobante: null },   // repetida, sin CUF, sin foto
        c3: { nit: '777', proveedor: 'Ferretería', nro_factura: '9', cuf: 'Z', monto: 300, fecha: '2026-11-21', comprobante: FOTO_PDF, origen: 'rendicion' },
        c4: { nit: '1020304050', proveedor: 'Anulada', nro_factura: '55', monto: 999, fecha: '2026-11-10', anulada: true },
        c5: { nit: '1020304050', proveedor: 'Otro mes', nro_factura: '56', monto: 50, fecha: '2026-10-30' },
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
    assert.deepEqual(d.compras.map((c) => c.id), ['c1', 'c2', 'c3']);
    assert.deepEqual(d.ventas.map((v) => v.id), ['v1', 'v2']);
    assert.equal(d.compras[1].monto, 250.56, '2 decimales');
    const t = d.observaciones.map((o) => o.problema).join(' | ');
    assert.match(t, /Sin código de autorización/); assert.match(t, /Repetida/); assert.match(t, /Sin foto/); assert.match(t, /NIT del proveedor/); assert.match(t, /Sin NIT\/CI/);
});

await prueba('resumen: débito, IT, crédito y saldo IVA a 2 decimales', async () => {
    const d = await IMP.datos(nuevo(), ['2026-11']);
    const r = IMP.resumen(['2026-11'], d.compras, d.ventas);
    assert.equal(r.total.ventas, 12100); assert.equal(r.total.debito_fiscal, 1573); assert.equal(r.total.it, 363);
    assert.equal(r.total.compras, 1550.56); assert.equal(r.total.credito_fiscal, 201.57); assert.equal(r.total.saldo_iva, 1371.43);
});

await prueba('meses: valida y limita a 12', async () => {
    assert.deepEqual(IMP.meses({ desde: '2026-11', hasta: '2027-01' }), ['2026-11', '2026-12', '2027-01']);
    assert.throws(() => IMP.meses({}), /mes/); assert.throws(() => IMP.meses({ desde: '2025-01', hasta: '2026-06' }), /12 meses/);
});

let res;
await prueba('paquete: Excel con hojas SIAT y PDF con las facturas (foto y PDF a imagen); enlaces; no cambia datos', async () => {
    const al = nuevo();
    const antes = JSON.stringify(al.datos.compras_facturadas) + JSON.stringify(al.datos.ingresos);
    res = await IMP.paquete(al, { mes: '2026-11' }, deps);
    assert.equal(JSON.stringify(al.datos.compras_facturadas) + JSON.stringify(al.datos.ingresos), antes, 'no toca los datos');
    assert.match(res.excel.url, /^https:\/\//); assert.match(res.pdf.url, /^https:\/\//);
    assert.equal(res.pdf.facturas_escaneadas, 3); assert.equal(res.pdf.compras_sin_foto, 1);
    assert.ok(res.pdf.paginas >= 1 + 1 + 3 + 1, 'resumen + libros + 2 páginas del PDF + 2 fotos');
    const xls = [...al.archivos.values()].find((f) => /spreadsheet/.test(f.mime));
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(xls.buf);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Resumen', 'Compras_SIAT', 'Ventas_SIAT', 'Detalle', 'Observaciones']);
    const c = wb.getWorksheet('Compras_SIAT');
    assert.equal(c.rowCount, 4); assert.equal(c.getRow(1).getCell(4).value, 'CODIGO DE AUTORIZACION');
    assert.equal(c.getRow(3).getCell(8).value, 250.56); assert.equal(c.getRow(3).getCell(20).value, 32.57, 'crédito fiscal redondeado');
    assert.equal(c.getRow(2).getCell(7).value, '05/11/2026');
    assert.equal(wb.getWorksheet('Ventas_SIAT').rowCount, 3);
    mkdirSync('salida', { recursive: true });
    writeFileSync('salida/prueba.xlsx', xls.buf); writeFileSync('salida/prueba.pdf', [...al.archivos.values()].find((f) => /pdf/.test(f.mime)).buf);
    // repetir sin cambios: mismos archivos, sin volver a bajar las fotos
    const nb = bajadas.length;
    const otra = await IMP.paquete(al, { mes: '2026-11' }, deps);
    assert.equal(otra.reutilizado, true); assert.equal(otra.pdf.url, res.pdf.url); assert.equal(bajadas.length, nb);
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

console.log(`\n${ok}/${n} pruebas OK`);
