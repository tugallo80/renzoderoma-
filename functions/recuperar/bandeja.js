/**
 * Bandeja de comprobantes de WhatsApp (decisión del 23/12, docs/bandeja-comprobantes.md).
 *
 * El problema: para pegar un comprobante, las herramientas pedían la foto DENTRO del mensaje del modelo (base64). Un
 * modelo no puede copiar 1 MB de texto en una llamada, así que Kay registraba el pago y la foto se caía.
 *
 * La solución: la foto nunca pasa por el modelo.
 *   1. Cada foto o PDF que el dueño manda a Kay lo sube el CÓDIGO de Kay a esta bandeja apenas llega (kayApi →
 *      bandeja_guardar). Es un lote permanente de Recuperar comprobantes (recuperar/bandeja_whatsapp): se guarda en
 *      Storage, la IA lo lee (monto, fecha, nro de transacción o de factura, a quién se pagó) y queda indexado por el
 *      id del mensaje de WhatsApp (refs/{sha del id}).
 *   2. Las herramientas que registran plata aceptan comprobante_ref (el id del mensaje o el sha del archivo) en vez de
 *      la foto: el servidor la busca en la bandeja, la pega y marca el archivo como usado (no se pega dos veces).
 *   3. Barrido: lo que llegó antes de que se registre el movimiento se pega solo cuando aparece el movimiento, pero SOLO
 *      si coincide el número de transacción o de factura y el monto, y el movimiento no tiene foto. Nunca registra nada.
 *   4. Lo que sigue sin pegar después de 24 h se le avisa al dueño (avisos_kay), una vez por archivo.
 */
const crypto = require("crypto");
const Rec = require("./api");

const LOTE = "bandeja_whatsapp";
const SHA = /^[a-f0-9]{24}$/;
const DIA = 24 * 3600 * 1000;
const claveRef = (ref) => crypto.createHash("sha256").update(String(ref)).digest("hex").slice(0, 24);
const texto = (t, max) => String(t == null ? "" : t).replace(/\s+/g, " ").trim().slice(0, max);
const valores = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, v]) => v && typeof v === "object");

class ErrorBandeja extends Error { constructor(m, s) { super(m); this.status = s || 400; } }
const falla = (m, s) => { throw new ErrorBandeja(m, s); };

async function asegurarLote(almacen) {
    if (await almacen.leer(`recuperar/${LOTE}/info`)) return;
    await almacen.escribir(`recuperar/${LOTE}/info`, { nombre: "Bandeja de WhatsApp (Kay)", creado: almacen.ahora(), permanente: true });
}

async function api(almacen, b, quien, deps) {
    const r = await Rec.atender(almacen, b, quien, deps);
    if (r.status !== 200) falla((r.cuerpo && r.cuerpo.error) || `no se pudo (${r.status})`, r.status);
    return r.cuerpo;
}

/** ¿Se puede pegar sola? Mismo nro de transacción o de factura + mismo monto, una sola opción así, y sin foto. */
function pegableSola(a) {
    const c = a.candidatos || [];
    const fuertes = c.filter((x) => !x.tiene_foto && x.motivos.includes("mismo monto")
        && (x.motivos.includes("mismo nro de transacción") || x.motivos.includes("misma factura")));
    return fuertes.length === 1 && c[0] === fuertes[0] ? fuertes[0] : null;
}

/** Ya está: un movimiento con el mismo nro (transacción o factura) y monto que YA tiene foto (la pegó Kay por otro camino). */
function yaEstaba(a) {
    const c = (a.candidatos || []).filter((x) => x.tiene_foto && x.motivos.includes("mismo monto")
        && (x.motivos.includes("mismo nro de transacción") || x.motivos.includes("misma factura")));
    return c.length === 1 ? c[0] : null;
}

const resumenCand = (c) => ({ destino: c.destino, confianza: c.confianza, coincide_en: c.motivos, monto: c.monto, fecha: c.fecha, quien: c.quien, proyecto: c.proyecto, ya_tiene_foto: c.tiene_foto });

/**
 * Guarda un archivo que llegó por WhatsApp. b = { ref (id del mensaje), foto: {datos_base64, mime?}, archivo: {nombre, fecha, hora, autor, texto} }.
 * Idempotente por ref y por archivo. Devuelve lo leído y, si ya hay un movimiento que es exactamente este, lo pega.
 */
async function guardar(almacen, b, quien, deps) {
    const ref = texto(b.ref, 200) || falla("Falta ref (id del mensaje de WhatsApp).");
    await asegurarLote(almacen);
    const k = claveRef(ref);
    const previo = await almacen.leer(`recuperar/${LOTE}/refs/${k}`);
    let sha = previo && previo.sha, lectura = null;
    if (!sha) {
        // nombre único por mensaje: Recuperar junta archivos con el mismo nombre (y en WhatsApp todas las fotos se llaman igual)
        const arch = Object.assign({}, b.archivo || {});
        arch.nombre = `${texto(arch.nombre, 80) || "archivo"} · wa ${k.slice(0, 10)}`;
        const r = await api(almacen, { accion: "leer", lote: LOTE, foto: b.foto, archivo: arch }, quien, deps);
        sha = r.sha; lectura = r.lectura || null;
        await almacen.actualizarVarios({ [`recuperar/${LOTE}/refs/${k}`]: { sha, ref, creado: almacen.ahora() },
            [`recuperar/${LOTE}/archivos/${sha}/ref`]: ref });
    }
    const a = await estado(almacen, sha);
    const out = { ok: true, sha, repetida: !!previo || undefined, lectura: lectura || (a && a.lectura) || null };
    if (a && a.aplicado) return Object.assign(out, { ya_pegado: a.aplicado.destino || a.aplicado.via || true });
    const sola = a ? pegableSola(a) : null;
    if (sola) {
        try {
            await api(almacen, { accion: "aplicar", lote: LOTE, sha, destino: sola.destino }, quien, deps);
            return Object.assign(out, { pegado_en: resumenCand(sola) });
        } catch (err) { out.no_se_pudo_pegar = texto(err.message, 200); }
    }
    if (a && a.candidatos && a.candidatos.length) out.candidatos = a.candidatos.map(resumenCand);
    return out;
}

/** El archivo de la bandeja con sus candidatos recalculados (null si no existe). */
async function estado(almacen, sha) {
    const v = await api(almacen, { accion: "ver", lote: LOTE }, null, {});
    return v.archivos.find((x) => x.sha === sha) || null;
}

/** ref = id del mensaje de WhatsApp o sha del archivo → { sha, buf, mime, aplicado } */
async function resolver(almacen, ref) {
    const r = texto(ref, 200) || falla("comprobante_ref vacío.");
    let sha = SHA.test(r) && (await almacen.leer(`recuperar/${LOTE}/archivos/${r}/ruta`)) ? r : null;
    if (!sha) { const x = await almacen.leer(`recuperar/${LOTE}/refs/${claveRef(r)}`); sha = x && x.sha; }
    if (!sha) falla(`No encontré el comprobante ${r} en la bandeja de WhatsApp (¿llegó la foto? Kay la sube sola al recibirla).`, 404);
    const a = await almacen.leer(`recuperar/${LOTE}/archivos/${sha}`);
    if (!a || !a.ruta) falla(`El comprobante ${r} no tiene archivo.`, 404);
    const buf = await almacen.bajarArchivo(a.ruta);
    const mime = a.ext === "pdf" ? "application/pdf" : a.ext === "png" ? "image/png" : a.ext === "webp" ? "image/webp" : "image/jpeg";
    return { sha, buf, mime, aplicado: a.aplicado || null, lectura: a.lectura || null };
}

/** Marca el archivo como usado por una herramienta (así no se pega dos veces ni queda como pendiente). */
async function marcarUsado(almacen, sha, uso) {
    await almacen.actualizar(`recuperar/${LOTE}/archivos/${sha}`, { aplicado: Object.assign({ fecha: almacen.ahora() }, uso) });
}

/**
 * Barrido (cada ~3 h, lo dispara el buzón de avisos de Kay): pega lo que ahora coincide exacto y avisa lo que lleva más
 * de 24 h sin movimiento. Nunca registra compras ni pagos. forzar: corre aunque haya corrido hace poco.
 */
async function barrer(almacen, quien, deps, op = {}) {
    if (!(await almacen.leer(`recuperar/${LOTE}/info`))) return { ok: true, sin_bandeja: true };
    const ahora = almacen.ahora();
    const ultimo = Number(await almacen.leer(`recuperar/${LOTE}/barrido`)) || 0;
    if (!op.forzar && ahora - ultimo < 3 * 3600 * 1000) return { ok: true, reciente: true };
    await almacen.escribir(`recuperar/${LOTE}/barrido`, ahora);
    const v = await api(almacen, { accion: "ver", lote: LOTE }, quien, deps);
    const pegados = [], pendientes = [], avisos = {};
    for (const a of v.archivos) {
        if (a.estado !== "leido" || !a.lectura || a.lectura.es_comprobante === false) continue;
        const sola = pegableSola(a);
        if (sola) {
            try { await api(almacen, { accion: "aplicar", lote: LOTE, sha: a.sha, destino: sola.destino }, quien, deps); pegados.push({ sha: a.sha, monto: a.lectura.monto, en: resumenCand(sola) }); continue; }
            catch (err) { /* queda pendiente */ }
        }
        const ya = yaEstaba(a);
        if (ya) { await marcarUsado(almacen, a.sha, { destino: ya.destino, via: "ya_tenia_foto" }); continue; }
        const creado = Number((await almacen.leer(`recuperar/${LOTE}/archivos/${a.sha}/creado`)) || 0);
        if (ahora - creado < DIA) continue;
        const l = a.lectura;
        pendientes.push({ sha: a.sha, fecha: l.fecha || a.origen.fecha || null, monto: l.monto, quien: l.beneficiario || l.emisor || null, detalle: l.detalle || null,
            nro: l.nro_transaccion || l.nro_factura || null, texto_chat: a.origen.texto || null, candidatos: (a.candidatos || []).length });
        if (!(await almacen.leer(`recuperar/${LOTE}/archivos/${a.sha}/avisado`))) avisos[`recuperar/${LOTE}/archivos/${a.sha}/avisado`] = ahora;
    }
    const nuevos = Object.keys(avisos).length;
    if (nuevos && op.avisar !== false) {
        const lista = pendientes.filter((p) => avisos[`recuperar/${LOTE}/archivos/${p.sha}/avisado`]).slice(0, 8)
            .map((p) => `• ${p.fecha || "s/f"} · Bs ${p.monto != null ? p.monto : "?"} · ${p.quien || p.detalle || "comprobante"}${p.nro ? ` (nro ${p.nro})` : ""}`).join("\n");
        const [ruta, val] = require("../avisos").entrada(almacen, { tipo: "comprobantes_sin_movimiento",
            texto: `Tenés ${nuevos} comprobante(s) que mandaste por WhatsApp y todavía no están en ninguna compra, pago ni rendición:\n${lista}\n¿Los registro? Decime a qué proyecto o trabajador va cada uno (o si no es un gasto).`,
            datos: { lote: LOTE, shas: pendientes.map((p) => p.sha).slice(0, 30) } });
        avisos[ruta] = val;
        await almacen.actualizarVarios(avisos);
    }
    return { ok: true, pegados, pendientes: pendientes.length, avisados: nuevos, detalle_pendientes: pendientes.slice(0, 30) };
}

const RUTAS = Rec.RUTAS.concat([/^avisos_kay\/[^/]+$/]);

/** Kay pegó la foto por su cuenta (registrar_compra, rendición…): la marca usada por el id del mensaje. Nunca tira. */
async function marcarPorRef(almacen, ref, uso) {
    try {
        const x = await almacen.leer(`recuperar/${LOTE}/refs/${claveRef(ref)}`);
        if (x && x.sha && !(await almacen.leer(`recuperar/${LOTE}/archivos/${x.sha}/aplicado`))) await marcarUsado(almacen, x.sha, uso);
        return !!(x && x.sha);
    } catch (err) { return false; }
}

module.exports = { LOTE, guardar, resolver, marcarUsado, marcarPorRef, barrer, pegableSola, yaEstaba, claveRef, RUTAS, ErrorBandeja };
