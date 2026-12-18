/**
 * Recuperar comprobantes (docs/recuperar-comprobantes.md).
 *
 * El dueño exporta un chat de WhatsApp (con archivos) o elige fotos sueltas; la app las comprime y las manda de a una.
 * Cada foto o PDF se guarda en Storage (recuperar/{lote}/{sha}.ext), la IA lee lo que dice (monto, fecha, nro de
 * transacción o de factura, quién cobra) y se cruza con lo que ya está cargado en la app:
 *   - compras (/compras)
 *   - pagos de mano de obra (licitaciones de cada proyecto)
 *   - movimientos de rendición (/caja_chica/{wid}/{depositos,gastos,devoluciones})
 * NADA se pega solo: aplicar lo pide el dueño (botón en la app o su "sí" en el conector) y usa las mismas operaciones de
 * cada módulo (compras.adjuntar_comprobante, licitaciones.adjuntar_comprobante_pago, rendiciones.adjuntar_comprobante),
 * que no pisan una foto que ya esté salvo reemplazar: true.
 *
 * Acciones (POST /api/recuperar, solo hub):
 *   crear_lote {nombre?}                                   → {lote}
 *   leer       {lote, foto:{datos_base64}, archivo:{nombre, fecha?, hora?, autor?, texto?}}
 *              → guarda y lee la foto (la misma foto en cualquier lote no se vuelve a leer: sale de recuperar_sha)
 *   ver        {lote}                                      → cada archivo con lo leído y los candidatos (recalculados)
 *   lotes      {}                                          → lotes con cuántos archivos tiene cada uno
 *   aplicar    {lote, sha, destino, reemplazar?}           → pega la foto en el destino elegido
 *              destino = {tipo:"compra", id} | {tipo:"pago", cid, pid, lid, pago} | {tipo:"rendicion", worker_id, mov, id}
 *   descartar  {lote, sha, deshacer?}                      → no es un comprobante (o vuelve a la lista)
 *   proponer   {lote, sha}  → la IA decide qué hacer con un archivo con dudas o sin registro (elige el candidato, o arma la
 *              compra / el pago que falta con el proyecto que corresponde) y lo deja como `propuesta`. No escribe nada más.
 *   decidir    {lote, sha, decision} → como proponer + ejecutar, pero la decisión la toma quien llama (Claude por el
 *              conector, con la suscripción del dueño: sin IA paga). decision = lo mismo que devuelve la IA en proponer.
 *   ejecutar   {lote, sha}  → hace la propuesta guardada (el "sí" del dueño: botón "Aplicar"). Registrar usa
 *              compras.registrar y licitaciones.registrar_pago con idempotencia recuperar-{sha}: repetir no duplica.
 */
const crypto = require("crypto");

const RUTAS = [
    /^recuperar(\/|$)/, /^recuperar_sha(\/|$)/,
    /^compras$/, /^clientes$/, /^proyectos\/[^/]+$/, /^caja_chica$/, /^personal$/,
];
const ARCHIVOS = [/^recuperar\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.(jpg|png|webp|pdf)$/];

class ErrorPedido extends Error { constructor(msg, status) { super(msg); this.status = status || 400; } }
const falla = (m, s) => { throw new ErrorPedido(m, s); };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const texto = (t, max) => String(t == null ? "" : t).replace(/\s+/g, " ").trim().slice(0, max);
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const SHA = /^[a-f0-9]{24}$/;
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const MAX = 8 * 1024 * 1024;
const valores = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, v]) => v && typeof v === "object");
const sinAcentos = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const digitos = (t) => String(t || "").replace(/\D/g, "");

function leerArchivo(foto) {
    const datos = String((foto && foto.datos_base64) || "").replace(/^data:[^,]*,/, "");
    if (!datos) falla("Falta la foto.");
    const buf = Buffer.from(datos, "base64");
    if (!buf.length) falla("La foto está vacía.");
    if (buf.length > MAX) falla("El archivo pesa más de 8 MB.", 413);
    const ext = buf[0] === 0xff && buf[1] === 0xd8 ? "jpg" : buf[0] === 0x89 && buf[1] === 0x50 ? "png"
        : buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP" ? "webp"
        : buf.slice(0, 5).toString() === "%PDF-" ? "pdf" : null;
    if (!ext) falla("Tiene que ser JPG, PNG, WEBP o PDF.");
    return { buf, ext, mime: ext === "jpg" ? "image/jpeg" : ext === "pdf" ? "application/pdf" : "image/" + ext,
        sha: crypto.createHash("sha256").update(buf).digest("hex").slice(0, 24) };
}

/** Lo que devuelve la IA, limpio: nunca se confía en su formato. */
function limpiarLectura(x) {
    const l = x && typeof x === "object" ? x : {};
    // "2.310,06" (Bolivia), "2,310.06", "1152,5" o "1152.5"
    const num = (v) => {
        let t = String(v == null ? "" : v).replace(/[^\d.,-]/g, "");
        if (t.includes(",") && t.includes(".")) t = t.lastIndexOf(",") > t.lastIndexOf(".") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
        else if (t.includes(",")) t = /,\d{3}$/.test(t) && !/,\d{1,2}$/.test(t) ? t.replace(/,/g, "") : t.replace(",", ".");
        const n = typeof v === "number" ? v : parseFloat(t);
        return isFinite(n) && n > 0 ? r2(n) : null;
    };
    const f = String(l.fecha || "").slice(0, 10);
    return {
        es_comprobante: l.es_comprobante !== false,
        tipo: ["qr", "transferencia", "factura", "recibo", "nota_venta", "proforma", "otro"].includes(l.tipo) ? l.tipo : "otro",
        monto: num(l.monto), fecha: FECHA.test(f) ? f : null, hora: texto(l.hora, 8) || null,
        nro_transaccion: digitos(l.nro_transaccion).slice(0, 20) || null,
        nro_factura: texto(l.nro_factura, 30) || null, nit: digitos(l.nit).slice(0, 15) || null,
        emisor: texto(l.emisor, 120) || null, beneficiario: texto(l.beneficiario, 120) || null,
        detalle: texto(l.detalle, 300) || null,
    };
}

// ------------------------------------------------------------------ lo cargado en la app (para cruzar)
async function movimientos(almacen) {
    const [compras, clientes, caja, personal] = await Promise.all([
        almacen.leer("compras"), almacen.leer("clientes"), almacen.leer("caja_chica"), almacen.leer("personal"),
    ]);
    const lista = [];
    valores(compras).forEach(([id, c]) => {
        if (c.estado === "anulada" || c.anulada) return;
        lista.push({ destino: { tipo: "compra", id }, fecha: String(c.fecha || "").slice(0, 10), monto: Number(c.total) || 0,
            quien: c.proveedor_nombre || "", texto: [c.nota, c.factura && c.factura.nro, c.proveedor_nombre].filter(Boolean).join(" "),
            nro_factura: c.factura && c.factura.nro ? String(c.factura.nro) : null, nit: c.factura && c.factura.nit ? digitos(c.factura.nit) : null,
            proyecto: c.proyecto ? c.proyecto.nombre || null : null, tiene_foto: !!(c.comprobante && (c.comprobante.url || c.comprobante.ruta)) });
    });
    for (const cid of Object.keys(clientes || {})) {
        if (!ID.test(cid)) continue;
        const ps = (await almacen.leer(`proyectos/${cid}`).catch(() => null)) || {};
        valores(ps).forEach(([pid, p]) => valores(p.licitaciones).forEach(([lid, l]) => {
            if (l.estado === "anulada" || l.estado === "eliminado") return;
            valores(l.pagos).forEach(([pk, pg]) => {
                if (pg.anulado || pg.estado === "anulado") return;
                lista.push({ destino: { tipo: "pago", cid, pid, lid, pago: pk }, fecha: String(pg.fecha || "").slice(0, 10), monto: Number(pg.monto) || 0,
                    quien: l.worker_name || "", texto: [pg.concepto, pg.nota, pg.nro, l.worker_name].filter(Boolean).join(" "),
                    proyecto: p.nombre || null, tiene_foto: !!pg.comprobante });
            });
        }));
    }
    valores(caja).forEach(([wid, w]) => ["depositos", "gastos", "devoluciones"].forEach((nodo) => valores(w[nodo]).forEach(([id, x]) => {
        if (x.anulado || x.estado === "anulado" || x.estado === "rechazado") return;
        const nombre = (personal && personal[wid] && personal[wid].nombre) || wid;
        lista.push({ destino: { tipo: "rendicion", worker_id: wid, mov: nodo === "depositos" ? "deposito" : nodo === "gastos" ? "gasto" : "devolucion", id },
            fecha: String(x.fecha || "").slice(0, 10), monto: Number(x.monto_total != null ? x.monto_total : x.monto) || 0,
            quien: [nombre, x.proveedor].filter(Boolean).join(" · "), texto: [x.concepto, x.proveedor, x.nro, x.detalle].filter(Boolean).join(" "),
            proyecto: x.proyecto ? x.proyecto.nombre || null : null, tiene_foto: !!x.comprobante });
    })));
    return lista;
}

const dias = (a, b) => (FECHA.test(a) && FECHA.test(b) ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : null);
const palabras = (t) => new Set(sinAcentos(t).split(/[^a-z0-9]+/).filter((p) => p.length >= 4 && !["banco", "economico", "pago", "compra", "factura", "srl", "ltda"].includes(p)));

/** Candidatos para una lectura, del más probable al menos. confianza: "segura" | "probable" | "dudosa". */
function cruzar(lectura, lista, origen) {
    if (!lectura || lectura.es_comprobante === false) return [];
    const nro = lectura.nro_transaccion && lectura.nro_transaccion.length >= 6 ? lectura.nro_transaccion : null;
    const pal = palabras([lectura.emisor, lectura.beneficiario].join(" "));
    const palChat = palabras(origen && origen.texto);   // "michelob", "pepsi"…: lo que escribió el dueño con la foto
    const res = [];
    lista.forEach((m) => {
        const motivos = [];
        let puntos = 0;
        if (nro && digitos(m.texto).includes(nro)) { puntos += 100; motivos.push("mismo nro de transacción"); }
        if (lectura.nro_factura && m.nro_factura && digitos(lectura.nro_factura) && digitos(lectura.nro_factura) === digitos(m.nro_factura)
            && (!lectura.nit || !m.nit || lectura.nit === m.nit)) { puntos += 100; motivos.push("misma factura"); }
        const mismoMonto = lectura.monto != null && Math.abs(lectura.monto - m.monto) <= 0.5;
        if (mismoMonto) { puntos += 40; motivos.push("mismo monto"); }
        if (!puntos) return;
        const d = dias(lectura.fecha, m.fecha);
        if (d === 0) { puntos += 30; motivos.push("mismo día"); } else if (d != null && d <= 2) { puntos += 20; motivos.push(`${d} día(s) de diferencia`); } else if (d != null && d <= 7) puntos += 5;
        else if (d != null && puntos < 100) return;   // mismo monto pero lejos en el tiempo: no sirve
        const pm = palabras([m.quien, m.texto].join(" "));
        if ([...pal].some((p) => pm.has(p))) { puntos += 15; motivos.push("mismo nombre"); }
        const pp = palabras(m.proyecto);
        if (pp.size && [...palChat].some((p) => pp.has(p))) { puntos += 20; motivos.push("el chat nombra el proyecto"); }
        if (m.tiene_foto) puntos -= 50;
        res.push({ destino: m.destino, puntos, motivos, fecha: m.fecha, monto: r2(m.monto), quien: m.quien || null, proyecto: m.proyecto, tiene_foto: m.tiene_foto,
            detalle: texto(m.texto, 160) || null });
    });
    res.sort((a, b) => b.puntos - a.puntos);
    const top = res.slice(0, 3);
    top.forEach((c, i) => {
        const siguiente = top[i + 1] ? top[i + 1].puntos : -Infinity;
        c.confianza = c.tiene_foto ? "dudosa" : (c.puntos >= 100 || c.puntos >= 70) && c.puntos - siguiente >= 20 && i === 0 ? "segura" : c.puntos >= 55 ? "probable" : "dudosa";
    });
    return top;
}

const claveDestino = (d) => (d ? [d.tipo, d.id || "", d.cid || "", d.pid || "", d.lid || "", d.pago || "", d.worker_id || "", d.mov || ""].join("|") : "");

// ------------------------------------------------------------------ acciones
async function crearLote(almacen, b, quien) {
    const nombre = texto(b.nombre, 120) || "WhatsApp";
    // el mismo chat subido otra vez (se cortó, o hubo errores): sigue en el mismo lote
    if (b.reusar === true) {
        const todo = (await almacen.leer("recuperar")) || {};
        const ya = valores(todo).filter(([, l]) => l.info && l.info.nombre === nombre).sort((x, y) => (y[1].info.creado || 0) - (x[1].info.creado || 0))[0];
        if (ya) return { ok: true, lote: ya[0], reusado: true };
    }
    const lote = almacen.nuevaClave();
    await almacen.escribir(`recuperar/${lote}/info`, { nombre, creado: almacen.ahora(), por: quien });
    return { ok: true, lote };
}

async function leer(almacen, b, quien, deps) {
    const lote = ID.test(String(b.lote || "")) ? b.lote : falla("Lote inválido.");
    if (!(await almacen.leer(`recuperar/${lote}/info`))) falla("No existe ese lote.", 404);
    const f = leerArchivo(b.foto);
    const a = b.archivo && typeof b.archivo === "object" ? b.archivo : {};
    const origen = { nombre: texto(a.nombre, 120) || null, fecha: FECHA.test(String(a.fecha || "")) ? a.fecha : null, hora: texto(a.hora, 8) || null,
        autor: texto(a.autor, 60) || null, texto: texto(a.texto, 400) || null };
    const ya = await almacen.leer(`recuperar/${lote}/archivos/${f.sha}`);
    // ya leída: no se paga de nuevo. Si había dado error, se vuelve a intentar.
    if (ya && ya.estado !== "error") return { ok: true, sha: f.sha, repetida: true, lectura: ya.lectura || null };
    // el mismo archivo del chat subido desde otro aparato (el celular y la PC comprimen distinto): una sola vez
    if (!ya && origen.nombre) {
        const otros = (await almacen.leer(`recuperar/${lote}/archivos`)) || {};
        const gemelo = valores(otros).find(([, x]) => x.origen && x.origen.nombre === origen.nombre && x.estado !== "error");
        if (gemelo) return { ok: true, sha: gemelo[0], repetida: true, lectura: gemelo[1].lectura || null };
    }
    // la misma foto en otro lote: se reusa la lectura (no se paga dos veces la IA)
    const previa = await almacen.leer(`recuperar_sha/${f.sha}`);
    let lectura = previa && previa.lectura ? previa.lectura : null;
    let ruta = (previa && previa.ruta) || (ya && ya.ruta) || null;
    let url = (previa && previa.url) || (ya && ya.url) || null;
    if (!ruta) {
        ruta = `recuperar/${lote}/${f.sha}.${f.ext}`;
        url = (await almacen.subirArchivo(ruta, f.buf, f.mime, { token: crypto.randomUUID() })) || null;
    }
    let error = null;
    if (!lectura) {
        try { lectura = limpiarLectura(await deps.leer(f.buf, f.mime, origen)); } catch (e) { error = texto(e && e.message, 200) || "No se pudo leer."; }
    }
    const reg = { ruta, url, ext: f.ext, origen, lectura: lectura || null, error, estado: lectura ? "leido" : "error", creado: almacen.ahora(), por: quien };
    const m = { [`recuperar/${lote}/archivos/${f.sha}`]: reg };
    if (lectura && !previa) m[`recuperar_sha/${f.sha}`] = { ruta, url, lectura, lote };
    await almacen.actualizarVarios(m);
    return { ok: true, sha: f.sha, lectura, error };
}

async function ver(almacen, b) {
    const lote = ID.test(String(b.lote || "")) ? b.lote : falla("Lote inválido.");
    const l = await almacen.leer(`recuperar/${lote}`);
    if (!l || !l.info) falla("No existe ese lote.", 404);
    const lista = await movimientos(almacen);
    // un destino ya usado por otro archivo de este lote no se vuelve a proponer
    const usados = new Set(valores(l.archivos).filter(([, a]) => a.aplicado).map(([, a]) => claveDestino(a.aplicado.destino)));
    // gemelos (mismo archivo del chat subido dos veces antes de este arreglo): queda uno, el pegado o el leído
    const rango = (x) => (x.aplicado ? 0 : x.estado === "leido" ? 1 : x.estado === "descartado" ? 2 : 3);
    const unicos = new Map();
    valores(l.archivos).forEach(([sha, a]) => {
        const k = (a.origen && a.origen.nombre) || sha;
        const previo = unicos.get(k);
        if (!previo || rango(a) < rango(previo[1])) unicos.set(k, [sha, a]);
    });
    const archivos = [...unicos.values()].map(([sha, a]) => {
        const cands = a.estado === "leido" ? cruzar(a.lectura, lista, a.origen).filter((c) => !usados.has(claveDestino(c.destino))) : [];
        return { sha, url: a.url || null, ext: a.ext || null, estado: a.aplicado ? "aplicado" : a.estado, origen: a.origen || {}, lectura: a.lectura || null, error: a.error || null,
            aplicado: a.aplicado || null, candidatos: a.aplicado ? [] : cands, propuesta: a.aplicado ? null : a.propuesta || null };
    }).sort((x, y) => String((x.lectura && x.lectura.fecha) || x.origen.fecha || "").localeCompare(String((y.lectura && y.lectura.fecha) || y.origen.fecha || "")));
    const cuenta = (fn) => archivos.filter(fn).length;
    return {
        lote, info: l.info, archivos,
        resumen: {
            total: archivos.length, aplicados: cuenta((a) => a.estado === "aplicado"), descartados: cuenta((a) => a.estado === "descartado"),
            seguros: cuenta((a) => a.estado === "leido" && a.candidatos[0] && a.candidatos[0].confianza === "segura"),
            con_dudas: cuenta((a) => a.estado === "leido" && a.candidatos[0] && a.candidatos[0].confianza !== "segura"),
            sin_registro: cuenta((a) => a.estado === "leido" && a.lectura && a.lectura.es_comprobante && !a.candidatos.length),
            no_comprobante: cuenta((a) => a.estado === "leido" && a.lectura && !a.lectura.es_comprobante), errores: cuenta((a) => a.estado === "error"),
        },
    };
}

async function lotes(almacen) {
    const todo = (await almacen.leer("recuperar")) || {};
    return { lotes: valores(todo).filter(([, l]) => l.info).map(([lote, l]) => ({ lote, nombre: l.info.nombre, creado: l.info.creado, archivos: Object.keys(l.archivos || {}).length }))
        .sort((a, b) => (b.creado || 0) - (a.creado || 0)) };
}

async function aplicar(almacen, b, quien, deps) {
    const lote = ID.test(String(b.lote || "")) ? b.lote : falla("Lote inválido.");
    const sha = SHA.test(String(b.sha || "")) ? b.sha : falla("Archivo inválido.");
    const a = await almacen.leer(`recuperar/${lote}/archivos/${sha}`);
    if (!a) falla("No existe ese archivo.", 404);
    if (a.aplicado) return { ok: true, ya_aplicado: true, destino: a.aplicado.destino };
    const d = b.destino && typeof b.destino === "object" ? b.destino : falla("Falta el destino.");
    const buf = await almacen.bajarArchivo(a.ruta);
    const foto = { datos_base64: buf.toString("base64") };
    const reemplazar = b.reemplazar === true;
    let r;
    if (d.tipo === "compra") {
        if (!ID.test(String(d.id || ""))) falla("Compra inválida.");
        r = await deps.modulos.compras({ accion: "adjuntar_comprobante", id: d.id, foto, reemplazar });
    } else if (d.tipo === "pago") {
        ["cid", "pid", "lid", "pago"].forEach((k) => { if (!ID.test(String(d[k] || ""))) falla("Pago inválido."); });
        r = await deps.modulos.licitaciones({ accion: "adjuntar_comprobante_pago", cid: d.cid, pid: d.pid, lid: d.lid, pago: d.pago, foto, reemplazar,
            idempotencia: `recuperar-${sha}-${d.pago}`, motivo: "Recuperado del WhatsApp" });
    } else if (d.tipo === "rendicion") {
        if (!ID.test(String(d.worker_id || "")) || !ID.test(String(d.id || "")) || !["deposito", "gasto", "devolucion"].includes(d.mov)) falla("Movimiento inválido.");
        r = await deps.modulos.rendiciones({ accion: "adjuntar_comprobante", worker_id: d.worker_id, tipo: d.mov, id: d.id, foto, reemplazar,
            idempotencia: `recuperar-${sha}-${d.id}` });
    } else falla("tipo de destino: compra, pago o rendicion.");
    if (!r || r.status !== 200) falla((r && r.cuerpo && r.cuerpo.error) || "No se pudo pegar.", (r && r.status) || 500);
    const destino = JSON.parse(JSON.stringify(d));
    await almacen.actualizar(`recuperar/${lote}/archivos/${sha}`, { aplicado: { destino, por: quien, fecha: almacen.ahora(), comprobante: r.cuerpo.comprobante || null } });
    return { ok: true, sha, destino, comprobante: r.cuerpo.comprobante || null };
}

async function descartar(almacen, b) {
    const lote = ID.test(String(b.lote || "")) ? b.lote : falla("Lote inválido.");
    const sha = SHA.test(String(b.sha || "")) ? b.sha : falla("Archivo inválido.");
    const a = await almacen.leer(`recuperar/${lote}/archivos/${sha}`);
    if (!a) falla("No existe ese archivo.", 404);
    if (a.aplicado) falla("Ya está pegado: no se descarta.", 409);
    await almacen.actualizar(`recuperar/${lote}/archivos/${sha}`, { estado: b.deshacer === true ? (a.lectura ? "leido" : "error") : "descartado" });
    return { ok: true, sha };
}

// ------------------------------------------------------------------ la IA propone, el dueño confirma
const CATEGORIAS = ["alquiler", "mantenimiento", "herramientas", "servicios", "insumos", "equipamiento", "otros"];
const ESTADOS_VIVOS = ["cotizacion", "planificacion", "produccion", "entregado", "cerrado"];

/** Proyectos (no archivados) y sus licitaciones vigentes: entre esto elige la IA. */
async function contexto(almacen) {
    const clientes = (await almacen.leer("clientes")) || {};
    const proyectos = [], licitaciones = [];
    for (const cid of Object.keys(clientes)) {
        if (!ID.test(cid)) continue;
        const cli = clientes[cid] || {};
        const ps = (await almacen.leer(`proyectos/${cid}`).catch(() => null)) || {};
        valores(ps).forEach(([pid, p]) => {
            if (p.archivado === true || !p.nombre || (p.estado && !ESTADOS_VIVOS.includes(p.estado))) return;
            proyectos.push({ cid, pid, nombre: String(p.nombre).slice(0, 80), cliente: String(cli.nombre || cli.empresa || cid).slice(0, 40), estado: p.estado || null });
            valores(p.licitaciones).forEach(([lid, l]) => {
                if (["anulada", "eliminado", "rechazado"].includes(l.estado)) return;
                licitaciones.push({ cid, pid, lid, proyecto: String(p.nombre).slice(0, 80), trabajador: String(l.worker_name || l.worker_id || "").slice(0, 60), estado: l.estado || null });
            });
        });
    }
    return { proyectos, licitaciones };
}

function limpiarPropuesta(x, cands, ctx) {
    const p = x && typeof x === "object" ? x : {};
    const por_que = texto(p.por_que, 200) || null;
    if ((p.accion === "pegar" || p.accion === "ya_estaba") && p.destino && typeof p.destino === "object") {
        // por el conector se elige el destino directo (los índices se corren cuando se pegan otros)
        const k = cands.findIndex((c) => claveDestino(c.destino) === claveDestino(p.destino));
        if (k >= 0) p.candidato = k;
    }
    if (p.accion === "pegar" || p.accion === "ya_estaba") {
        const i = Number(p.candidato);
        // ya cargado y con su foto: no hay nada que hacer (no se pisa la foto que tiene)
        if (Number.isInteger(i) && cands[i] && cands[i].tiene_foto) return { accion: "ya_estaba", destino: cands[i].destino, resumen: cands[i], por_que };
        if (Number.isInteger(i) && cands[i]) return { accion: "pegar", destino: cands[i].destino, resumen: cands[i], por_que };
    }
    const proy = ctx.proyectos.find((q) => q.cid === p.cid && q.pid === p.pid);
    if (p.accion === "registrar_pago") {
        const l = ctx.licitaciones.find((q) => q.cid === p.cid && q.pid === p.pid && q.lid === p.lid);
        if (l) return { accion: "registrar_pago", cid: l.cid, pid: l.pid, lid: l.lid, proyecto: l.proyecto, trabajador: l.trabajador, concepto: texto(p.concepto, 150) || "Pago", por_que };
    }
    if (p.accion === "registrar_compra") {
        const proveedor = texto(p.proveedor, 120) || null;
        if (proy) return { accion: "registrar_compra", cid: proy.cid, pid: proy.pid, proyecto: proy.nombre, proveedor, nota: texto(p.nota, 200) || null, por_que };
        if (CATEGORIAS.includes(p.categoria)) return { accion: "registrar_compra", categoria: p.categoria, proveedor, nota: texto(p.nota, 200) || null, por_que };
    }
    return { accion: "nada", por_que: por_que || "No sé a qué corresponde: decidilo vos." };
}

async function proponer(almacen, b, deps) {
    const lote = ID.test(String(b.lote || "")) ? b.lote : falla("Lote inválido.");
    const sha = SHA.test(String(b.sha || "")) ? b.sha : falla("Archivo inválido.");
    const a = await almacen.leer(`recuperar/${lote}/archivos/${sha}`);
    if (!a) falla("No existe ese archivo.", 404);
    if (a.aplicado) return { ok: true, ya_aplicado: true };
    if (a.estado !== "leido" || !a.lectura || !a.lectura.es_comprobante) falla("Ese archivo no es un comprobante leído.");
    const [lista, ctx, l] = await Promise.all([movimientos(almacen), contexto(almacen), almacen.leer(`recuperar/${lote}/archivos`)]);
    const usados = new Set(valores(l).filter(([, x]) => x.aplicado).map(([, x]) => claveDestino(x.aplicado.destino)));
    const cands = cruzar(a.lectura, lista, a.origen).filter((c) => !usados.has(claveDestino(c.destino)));
    let crudo;
    try { crudo = await deps.proponer({ lectura: a.lectura, origen: a.origen || {}, candidatos: cands, ...ctx, categorias: CATEGORIAS }); }
    catch (e) { falla("La IA no pudo decidir: " + (texto(e && e.message, 120) || "error"), 502); }
    const propuesta = limpiarPropuesta(crudo, cands, ctx);
    await almacen.actualizar(`recuperar/${lote}/archivos/${sha}`, { propuesta });
    return { ok: true, sha, propuesta };
}

async function decidir(almacen, b, quien, deps) {
    const decision = b.decision && typeof b.decision === "object" ? b.decision : falla("Falta la decisión.");
    if (decision.accion === "descartar") return descartar(almacen, b);
    const pr = await proponer(almacen, b, Object.assign({}, deps, { proponer: async () => decision }));
    if (pr.ya_aplicado) return pr;
    if (pr.propuesta.accion === "nada") return { ok: false, sha: b.sha, propuesta: pr.propuesta, nota: "Decisión inválida (proyecto, licitación o candidato que no existe): no se hizo nada." };
    return Object.assign({ propuesta: pr.propuesta }, await ejecutar(almacen, b, quien, deps));
}

async function ejecutar(almacen, b, quien, deps) {
    const lote = ID.test(String(b.lote || "")) ? b.lote : falla("Lote inválido.");
    const sha = SHA.test(String(b.sha || "")) ? b.sha : falla("Archivo inválido.");
    const a = await almacen.leer(`recuperar/${lote}/archivos/${sha}`);
    if (!a) falla("No existe ese archivo.", 404);
    if (a.aplicado) return { ok: true, ya_aplicado: true, destino: a.aplicado.destino };
    const p = a.propuesta || falla("No hay propuesta para este archivo.");
    if (p.accion === "ya_estaba" || (p.accion === "pegar" && p.resumen && p.resumen.tiene_foto)) {
        await almacen.actualizar(`recuperar/${lote}/archivos/${sha}`, { aplicado: { destino: JSON.parse(JSON.stringify(p.destino)), ya_estaba: true, por: quien, fecha: almacen.ahora() } });
        return { ok: true, sha, destino: p.destino, ya_estaba: true };
    }
    if (p.accion === "pegar") return aplicar(almacen, { lote, sha, destino: p.destino }, quien, deps);
    if (p.accion === "nada") falla("La IA no propuso nada para este archivo: decidilo vos.");
    const L = a.lectura || {};
    if (!(L.monto > 0)) falla("No se leyó el monto: registralo a mano.");
    const buf = await almacen.bajarArchivo(a.ruta);
    const foto = { datos_base64: buf.toString("base64") };
    const medio = L.tipo === "transferencia" ? "transferencia" : L.tipo === "qr" ? "qr" : null;
    const trans = L.nro_transaccion ? `trans. ${L.nro_transaccion}` : null;
    const idempotencia = `recuperar-${sha}`;
    let r, destino;
    if (p.accion === "registrar_compra") {
        const factura = L.tipo === "factura" && L.nro_factura && L.nit ? { nit: L.nit, razon_social: L.emisor || undefined, nro: L.nro_factura, fecha: L.fecha || undefined, monto: L.monto } : undefined;
        const nota = [p.nota || L.detalle, trans, "Recuperado del WhatsApp"].filter(Boolean).join(" · ");
        r = await deps.modulos.compras({ accion: "registrar", idempotencia, total: L.monto, fecha: L.fecha || (a.origen && a.origen.fecha) || undefined,
            cid: p.cid, pid: p.pid, categoria: p.categoria, proveedor: { nombre: p.proveedor || L.beneficiario || L.emisor || undefined, nit: factura ? undefined : L.nit || undefined },
            factura, nota, foto, pagado_con: medio ? { medio } : undefined, origen: { tipo: "directa", ref: `recuperar/${lote}/${sha}` } });
        if (r && r.status === 200) destino = { tipo: "compra", id: r.cuerpo.id };
    } else if (p.accion === "registrar_pago") {
        r = await deps.modulos.licitaciones({ accion: "registrar_pago", idempotencia, cid: p.cid, pid: p.pid, lid: p.lid, monto: L.monto,
            fecha: L.fecha || (a.origen && a.origen.fecha) || undefined, concepto: [p.concepto, trans].filter(Boolean).join(" · "), tipo: "pago",
            foto, nro: L.nro_transaccion || undefined, pagado_con: medio ? { medio } : undefined });
        if (r && r.status === 200) destino = { tipo: "pago", cid: p.cid, pid: p.pid, lid: p.lid, pago: r.cuerpo.pago };
    } else falla("Propuesta inválida.");
    if (!r || r.status !== 200) falla((r && r.cuerpo && r.cuerpo.error) || "No se pudo registrar.", (r && r.status) || 500);
    await almacen.actualizar(`recuperar/${lote}/archivos/${sha}`, { aplicado: { destino: JSON.parse(JSON.stringify(destino)), registrado: true,
        repetida: !!r.cuerpo.repetida, por: quien, fecha: almacen.ahora() } });
    return { ok: true, sha, destino, registrado: true, repetida: !!r.cuerpo.repetida };
}

const limpiarQuien = (q) => ({ uid: q && q.uid ? String(q.uid).slice(0, 128) : null, nombre: q && q.nombre ? String(q.nombre).slice(0, 120) : null, via: (q && q.via) || "app" });

async function atender(almacen, cuerpo, quienCrudo, deps) {
    const b = cuerpo && typeof cuerpo === "object" && !Array.isArray(cuerpo) ? cuerpo : {};
    const quien = limpiarQuien(quienCrudo);
    try {
        let r;
        switch (b.accion) {
            case "crear_lote": r = await crearLote(almacen, b, quien); break;
            case "leer": r = await leer(almacen, b, quien, deps); break;
            case "ver": r = await ver(almacen, b); break;
            case "lotes": r = await lotes(almacen); break;
            case "aplicar": r = await aplicar(almacen, b, quien, deps); break;
            case "descartar": r = await descartar(almacen, b); break;
            case "proponer": r = await proponer(almacen, b, deps); break;
            case "ejecutar": r = await ejecutar(almacen, b, quien, deps); break;
            case "decidir": r = await decidir(almacen, b, quien, deps); break;
            default: falla("Acción desconocida.");
        }
        return { status: 200, cuerpo: r };
    } catch (e) {
        if (e instanceof ErrorPedido) return { status: e.status, cuerpo: { error: e.message } };
        console.error("[recuperarApi]", e);
        return { status: 500, cuerpo: { error: "Error interno." } };
    }
}

module.exports = { atender, contexto, limpiarPropuesta, cruzar, limpiarLectura, movimientos, RUTAS, ARCHIVOS, ErrorPedido };
