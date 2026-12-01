/**
 * Envíos de Kay por WhatsApp o por mail, pedidos desde el conector MCP (herramientas enviar_por_whatsapp y
 * enviar_por_mail; la oficina de agentes las usa con su token de servicio). Rubik NO envía: valida, registra y le pasa el
 * pedido a Kay (buzón avisos_kay + empujar), que lo manda desde SU número de WhatsApp o SU correo y devuelve el resultado
 * (kayApi envio_resultado). Docs: docs/envios-kay.md.
 *
 * Reglas:
 *  - Quien llama confirma con el usuario ANTES (la herramienta exige `confirmado_por` y `confirmacion`, el texto con
 *    que el usuario dijo que sí). El servidor no puede ver esa charla: lo registra.
 *  - Cada envío queda en envios_kay/{id}: canal, destino, asunto, mensaje, archivo, quién lo pidió, quién confirmó,
 *    cuándo, estado (pendiente → enviado | fallo) y el resultado de Kay.
 *  - Límite de envíos por hora (config/envios_kay/limite_hora; por defecto 20), contando todos los canales.
 *  - Archivos SOLO del bucket privado gs://rubik-bolivia-oficina (lo lee la cuenta de servicio de las Functions; nunca
 *    se aceptan URLs externas ni de otros buckets). Kay lo pide con kayApi envio_archivo {id}.
 */
const C = require("../operaciones/comun");
const AV = require("../avisos");

const BUCKET = "rubik-bolivia-oficina";
const MAX_ARCHIVO = 15 * 1024 * 1024;
const LIMITE_HORA = 20;
const HORA = 60 * 60 * 1000;
const RUTAS = [/^envios_kay(\/|$)/, /^config\/envios_kay(\/|$)/, /^operaciones_idem\/[^/]+$/].concat(AV.RUTAS);
const ARCHIVO = /^gs:\/\/rubik-bolivia-oficina\/([A-Za-z0-9][A-Za-z0-9._\-/ ]{0,400})$/;
const CANALES = { whatsapp: "enviar_whatsapp", mail: "enviar_mail" };

/** Número de WhatsApp: solo dígitos con código de país. 8 dígitos sueltos = Bolivia (591). */
function numeroWhatsapp(n) {
    let d = String(n || "").replace(/[\s()+.-]/g, "");
    if (!/^\d{8,15}$/.test(d)) C.falla("Número inválido: con código de país, ej. 59170000000.");
    if (d.length === 8) d = "591" + d;
    return d;
}
function correo(c) {
    const t = String(c || "").trim().toLowerCase();
    if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/.test(t) || t.length > 160) C.falla("Correo inválido.");
    return t;
}
function rutaArchivo(url) {
    if (url == null || url === "") return null;
    const m = ARCHIVO.exec(String(url).trim());
    if (!m || m[1].includes("..") || m[1].includes("//")) C.falla(`El archivo tiene que estar en el bucket privado gs://${BUCKET}/ (no se aceptan links externos).`);
    return m[1];
}

async function enviosUltimaHora(almacen) {
    const ahora = almacen.ahora();
    const todos = (await almacen.leer("envios_kay")) || {};
    return Object.values(todos).filter((e) => e && e.creado > ahora - HORA).length;
}

/**
 * Registra el pedido y avisa a Kay. deps: { metaArchivo(ruta) → {bytes, mime}, empujar(almacen) }.
 * e: canal-específico + { pedido_por, confirmado_por, confirmacion, idempotencia }.
 */
async function pedir(almacen, canal, e, quien, deps) {
    if (!CANALES[canal]) C.falla("Canal inválido.");
    const destino = canal === "whatsapp" ? numeroWhatsapp(e.numero) : correo(e.correo);
    const mensaje = C.texto(e.mensaje, 4000);
    if (!mensaje) C.falla("Falta el mensaje.");
    const asunto = canal === "mail" ? (C.texto(e.asunto, 200) || C.falla("Falta el asunto.")) : null;
    const confirmacion = C.texto(e.confirmacion, 300);
    const confirmadoPor = C.texto(e.confirmado_por, 80);
    if (!confirmacion || !confirmadoPor) C.falla("Antes de enviar, confirmá con el usuario: confirmado_por (quién dijo que sí) y confirmacion (lo que dijo).");
    const pedidoPor = C.texto(e.pedido_por, 80) || confirmadoPor;
    const ruta = rutaArchivo(e.archivo_url);
    return C.unaVez(almacen, `envio:${quien.uid || "-"}:${e.idempotencia}`, async () => {
        const cfg = (await almacen.leer("config/envios_kay")) || {};
        const limite = Number(cfg.limite_hora) > 0 ? Math.min(Number(cfg.limite_hora), 500) : LIMITE_HORA;
        if ((await enviosUltimaHora(almacen)) >= limite) C.falla(`Límite de ${limite} envíos por hora alcanzado. Probá más tarde.`, 429);
        let archivo = null;
        if (ruta) {
            let meta;
            try { meta = await deps.metaArchivo(ruta); } catch (err) { C.falla(`No encontré gs://${BUCKET}/${ruta}.`, 404); }
            if (!(meta.bytes > 0) || meta.bytes > MAX_ARCHIVO) C.falla("El archivo está vacío o pesa más de 15 MB.");
            archivo = { url: `gs://${BUCKET}/${ruta}`, nombre: ruta.split("/").pop(), bytes: meta.bytes, mime: meta.mime || null };
        }
        const id = almacen.nuevaClave();
        const ahora = almacen.ahora();
        const registro = { canal, destino, asunto, mensaje, archivo, pedido_por: pedidoPor, confirmado_por: confirmadoPor, confirmacion,
            via: quien.via || null, cuenta: quien.uid || null, creado: ahora, estado: "pendiente" };
        const quienTxt = pedidoPor === confirmadoPor ? pedidoPor : `${pedidoPor} (confirmó ${confirmadoPor})`;
        const [ak, av] = AV.entrada(almacen, {
            tipo: CANALES[canal],
            texto: `${quienTxt} pide enviar por ${canal === "whatsapp" ? "WhatsApp a +" + destino : "mail a " + destino}${asunto ? ` («${asunto}»)` : ""}${archivo ? ` con ${archivo.nombre}` : ""}.`,
            datos: { envio_id: id, canal, destino, asunto, mensaje, archivo: archivo ? { nombre: archivo.nombre, mime: archivo.mime, bytes: archivo.bytes } : null },
        });
        await almacen.actualizarVarios({ [`envios_kay/${id}`]: registro, [ak]: av });
        if (deps.empujar) await deps.empujar(almacen);
        return { ok: true, envio_id: id, estado: "pendiente", canal, destino, aviso: "Kay lo envía desde su " + (canal === "whatsapp" ? "WhatsApp" : "correo") + "; el resultado queda en el registro." };
    });
}

/** Kay devuelve el resultado del envío. */
async function resultado(almacen, b) {
    const id = C.id(b.id, "Envío");
    const r = await almacen.leer(`envios_kay/${id}`);
    if (!r) C.falla("No existe ese envío.", 404);
    const estado = ["enviado", "fallo"].includes(b.estado) ? b.estado : C.falla("estado: enviado o fallo.");
    await almacen.actualizarVarios({ [`envios_kay/${id}/estado`]: estado, [`envios_kay/${id}/resultado`]: { fecha: almacen.ahora(), detalle: C.texto(b.detalle, 500) || null } });
    return { ok: true, id, estado };
}

/** Kay pide el archivo de un envío (lo lee la cuenta de servicio del bucket privado). */
async function archivoDe(almacen, b, deps) {
    const id = C.id(b.id, "Envío");
    const r = await almacen.leer(`envios_kay/${id}`);
    if (!r) C.falla("No existe ese envío.", 404);
    if (!r.archivo) C.falla("Ese envío no lleva archivo.", 404);
    const ruta = rutaArchivo(r.archivo.url);
    const buf = await deps.bajar(ruta);
    return { nombre: r.archivo.nombre, mime: r.archivo.mime || "application/octet-stream", bytes: buf.length, base64: Buffer.from(buf).toString("base64") };
}

async function registro(almacen, b) {
    const lim = Math.min(Math.max(parseInt(b && b.limite, 10) || 30, 1), 200);
    const todos = (await almacen.leer("envios_kay")) || {};
    return { envios: Object.entries(todos).filter(([, e]) => e).sort((a, z) => (z[1].creado || 0) - (a[1].creado || 0)).slice(0, lim)
        .map(([id, e]) => ({ id, canal: e.canal, destino: e.destino, asunto: e.asunto || undefined, mensaje: String(e.mensaje || "").slice(0, 200),
            archivo: e.archivo ? e.archivo.nombre : undefined, pedido_por: e.pedido_por, confirmado_por: e.confirmado_por,
            creado: new Date(e.creado).toISOString(), estado: e.estado })) };
}

/** Dependencias reales: el bucket privado de la oficina con la cuenta de las Functions. */
function depsReales(admin) {
    const bucket = () => admin.storage().bucket(BUCKET);
    return {
        metaArchivo: async (ruta) => { const [m] = await bucket().file(ruta).getMetadata(); return { bytes: Number(m.size) || 0, mime: m.contentType || null }; },
        bajar: async (ruta) => { const [buf] = await bucket().file(ruta).download(); return buf; },
        empujar: (almacen) => AV.empujar(almacen),
    };
}

module.exports = { pedir, resultado, archivoDe, registro, depsReales, RUTAS, BUCKET, LIMITE_HORA, numeroWhatsapp, rutaArchivo };
