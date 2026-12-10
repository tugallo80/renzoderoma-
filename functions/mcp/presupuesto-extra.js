/**
 * Condiciones y PDF del presupuesto por el conector, con la MISMA lógica de presupuesto.html:
 *   cambiar_impuestos        → el switch "Impuestos" (presupuesto/impuestos): la app tiene una sola opción, IVA 13% + IT 3%
 *                              sobre (subtotal − descuento). Recalcula presupuesto_total como calcGlobal().
 *   cambiar_entrega          → la casilla "Entrega" (presupuesto/cond/entrega): un plazo ("15 días hábiles") o una fecha. Sale en
 *                              las condiciones del PDF.
 *   generar_pdf_presupuesto  → el PDF del cliente con el mismo generador que el botón de la app (functions/pdf/compartido/
 *                              pdf-cotizacion.js, vía functions/documentos) y un enlace de descarga para mandarlo.
 * Antes de cambiar algo, copia el presupuesto en /respaldos_agente (como aplicar_al_presupuesto).
 */
const crypto = require("crypto");

const IVA = 0.13, IT = 0.03;
const MAX_PDF = 10 * 1024 * 1024;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
/** stripZeros() de presupuesto.html. */
const num = (v) => Math.round((parseFloat(String(v).replace(",", ".")) || 0) * 100) / 100;
const lista = (x) => (Array.isArray(x) ? x : Object.keys(x || {}).sort((a, b) => Number(a) - Number(b)).map((k) => x[k])).filter(Boolean);

const Versiones = require("../agente/compartido/versiones.js");

/** calcGlobal() de presupuesto.html: subtotal de los ítems prendidos, descuento en %, IVA e IT sobre la base. */
function totales(pres, impuestos) {
    let subtotal = 0;
    // solo la versión de trabajo (aprobada, o la activa): presupuesto_total es el total de esa versión. Sin versiones = todo.
    lista(Versiones.enTrabajo(pres).filas.map((f) => f.item)).forEach((i) => { if (i.type !== "chapter" && i.activo !== false) subtotal += num(i.cant) * num(i.pu); });
    const pct = parseFloat(pres.descuento_pct) || 0;
    const descuento = Math.round(subtotal * pct / 100 * 100) / 100;
    const base = subtotal - descuento;
    const iva = impuestos ? base * IVA : 0, it = impuestos ? base * IT : 0;
    return { subtotal: r2(subtotal), descuento: descuento || undefined, iva: r2(iva), it: r2(it), total: r2(base + iva + it), total_exacto: base + iva + it };
}

/** Nombre de archivo apto para la ruta de Storage (solo A-Z, 0-9, _ . -), conservando lo legible. */
function rutaSegura(nombre) {
    const base = String(nombre || "presupuesto.pdf").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\.pdf$/i, "")
        .replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/_+/g, "_").replace(/^[_.]+|[_.]+$/g, "").slice(0, 120);
    return `${base || "presupuesto"}.pdf`;
}

module.exports = function crear({ falla, proyecto, acotar }) {
    const VER = require("../agente/compartido/versiones.js");
    /** "v2", "V2", "2", "V2 – Letrero…" → id de la versión; si no existe, falla con las que hay. */
    async function idVersion(al, e, pedida) {
        const pres = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
        const vs = VER.lista(pres.versiones, VER.comoLista(pres.items));
        const t = pedida.toLowerCase();
        const num = /^v?\s*(\d+)$/.exec(t);
        const v = vs.find((x) => x.id.toLowerCase() === t) || (num && vs.find((x) => x.id.toLowerCase() === `v${num[1]}`))
            || vs.find((x) => String(x.nombre).toLowerCase() === t) || vs.find((x) => String(x.nombre).toLowerCase().startsWith(t + " "));
        if (!v) falla(`no existe la versión "${pedida}" en este presupuesto. Hay: ${vs.map((x) => `${x.id} (${x.nombre}, ${x.estado})`).join("; ") || "ninguna"}`);
        return v.id;
    }
    const rutas = (cid, pid) => [
        new RegExp(`^proyectos/${esc(cid)}/${esc(pid)}/(presupuesto|presupuesto/impuestos|presupuesto/cond/entrega|presupuesto_total)$`),
        /^respaldos_agente\/\d{4}-\d{2}-\d{2}$/,
    ];
    async function respaldar(al, e, pres, motivo, uid) {
        const ahora = al.ahora();
        const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
        const id = await al.agregar(`respaldos_agente/${dia}`, { ruta: `proyectos/${e.cid}/${e.pid}/presupuesto`, antes: JSON.stringify({ impuestos: pres.impuestos || false, cond: pres.cond || null }), motivo, fecha: ahora, por: uid });
        return `respaldos_agente/${dia}/${id}`;
    }
    const P_CID = { type: "string", description: "Id del cliente." }, P_PID = { type: "string", description: "Id del proyecto." };

    return [
        {
            def: {
                name: "cambiar_impuestos",
                title: "Prender o apagar los impuestos del presupuesto",
                description: "SOLO si el dueño lo pidió explícitamente (es su decisión, no la tomes vos): prende o apaga el switch \"Impuestos\" del presupuesto, igual que en la app. La app tiene una sola opción: IVA 13% + IT 3% (16%) sobre el subtotal menos el descuento; no hay IVA solo ni IT solo ni otro %. Devuelve los totales recalculados como la app.",
                inputSchema: { type: "object", properties: {
                    cid: P_CID, pid: P_PID,
                    impuestos: { type: "boolean", description: "true: con IVA 13% + IT 3%. false: sin impuestos." },
                }, required: ["cid", "pid", "impuestos"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const nombre = await proyecto(almacen, e, false);
                const al = acotar(almacen, rutas(e.cid, e.pid));
                const base = `proyectos/${e.cid}/${e.pid}`;
                const pres = await al.leer(`${base}/presupuesto`);
                if (!pres || !pres.items) falla("el proyecto no tiene presupuesto");
                const t = totales(pres, e.impuestos);
                const antes = !!pres.impuestos;
                let respaldo;
                if (antes !== e.impuestos) {
                    respaldo = await respaldar(al, e, pres, "cambiar_impuestos (conector Claude)", uid);
                    await al.escribir(`${base}/presupuesto/impuestos`, e.impuestos);
                    await al.escribir(`${base}/presupuesto_total`, t.total_exacto);
                }
                delete t.total_exacto;
                return { ok: true, proyecto: nombre, impuestos: e.impuestos ? "IVA 13% + IT 3%" : "sin impuestos", sin_cambio: antes === e.impuestos || undefined, totales: t, respaldo,
                    aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue." };
            },
        },
        {
            def: {
                name: "cambiar_entrega",
                title: "Plazo o fecha de entrega del presupuesto",
                description: "Escribe la casilla \"Entrega\" de las condiciones del presupuesto (sale en el PDF, junto a forma de pago y validez): un plazo (\"15 días hábiles\") o una fecha (\"20/12/2026\"). Solo lo que dijo el dueño, sin inventar plazos. Texto vacío la borra. Para leerla: ver_presupuesto (campo entrega).",
                inputSchema: { type: "object", properties: {
                    cid: P_CID, pid: P_PID,
                    entrega: { type: "string", maxLength: 80, description: "Plazo o fecha, tal como lo dijo el dueño. \"\" para borrarla." },
                }, required: ["cid", "pid", "entrega"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const nombre = await proyecto(almacen, e, false);
                const al = acotar(almacen, rutas(e.cid, e.pid));
                const base = `proyectos/${e.cid}/${e.pid}`;
                const pres = await al.leer(`${base}/presupuesto`);
                if (!pres) falla("el proyecto no tiene presupuesto");
                const entrega = String(e.entrega || "").replace(/\s+/g, " ").trim().slice(0, 80);
                const antes = (pres.cond && pres.cond.entrega) || "";
                let respaldo;
                if (antes !== entrega) {
                    respaldo = await respaldar(al, e, pres, "cambiar_entrega (conector Claude)", uid);
                    await al.escribir(`${base}/presupuesto/cond/entrega`, entrega || null);
                }
                return { ok: true, proyecto: nombre, entrega: entrega || null, anterior: antes && antes !== entrega ? antes : undefined, respaldo,
                    aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue." };
            },
        },
        {
            def: {
                name: "generar_pdf_presupuesto",
                title: "PDF del presupuesto",
                description: "Genera el PDF del presupuesto para el cliente con el MISMO formato que el botón de la app (logo, ítems prendidos, imágenes, condiciones con forma de pago, validez y entrega, anexo de imágenes) y devuelve un enlace https de descarga y el nombre del archivo, para mandarlo (por ejemplo, por WhatsApp). modo impuestos_por_item: cada ítem con su precio con IVA/IT incluido. Si el presupuesto tiene versiones, sale la versión de trabajo (la aprobada; si no, la activa), con la versión en el nombre del archivo y en el encabezado; con version (id o número) saca el PDF de OTRA versión sin activarla ni tocar los totales. El enlace deja de valer al generar otro PDF del mismo proyecto.",
                inputSchema: { type: "object", properties: {
                    cid: P_CID, pid: P_PID,
                    modo: { type: "string", enum: ["normal", "impuestos_por_item"], description: "Por defecto normal." },
                    version: { type: "string", description: "Opcional: versión a sacar, por id (\"v2\") o número (\"2\"). NO la activa ni cambia totales: solo genera su PDF. Sin version, la de trabajo." },
                    version_id: { type: "string", description: "Igual que version (nombre viejo)." },
                }, required: ["cid", "pid"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            },
            async correr(almacen, uid, e) {
                await proyecto(almacen, e, false);
                const D = require("../documentos");
                const modo = e.modo === "impuestos_por_item" ? "impuestos_por_item" : "normal";
                const al = acotar(almacen, D.RUTAS);
                const pedida = String(e.version || e.version_id || "").trim();
                const version_id = pedida ? await idVersion(al, e, pedida) : undefined;
                let r;
                try { r = await D.TIPOS.cotizacion(al, { cid: e.cid, pid: e.pid, modo, version_id }); }
                catch (err) {
                    if (err && err.status) falla(err.message);
                    console.warn("[rubikMcp] generar_pdf_presupuesto (armado)", String(err && err.stack || err).slice(0, 500));
                    falla(`no se pudo armar el PDF${version_id ? ` de la versión ${version_id}` : ""}: ${String(err && err.message || err).slice(0, 200)}`);
                }
                const buf = Buffer.from(r.doc.output("arraybuffer"));
                if (buf.length > MAX_PDF) falla(`el PDF pesa ${(buf.length / 1048576).toFixed(1)} MB (máximo 10 MB): revisá las imágenes de los ítems`);
                // el nombre para el cliente puede llevar espacios y acentos ("… - Versión 2 ….pdf"); la ruta en Storage, no
                const ruta = `documentos/${e.cid}/${e.pid}/${rutaSegura(r.nombre)}`;
                let url;
                try { url = await almacen.subirArchivo(ruta, buf, "application/pdf", { token: crypto.randomUUID() }); }
                catch (err) { falla(`el PDF "${r.nombre}" se armó pero no se pudo guardar en Storage (${ruta}): ${String(err && err.message || err).slice(0, 200)}`); }
                console.log("[rubikMcp] generar_pdf_presupuesto", JSON.stringify({ pid: e.pid, modo, version: version_id || null, kb: Math.round(buf.length / 1024) }));
                return { ok: true, nombre: r.nombre, url, mime: "application/pdf", bytes: buf.length, paginas: r.doc.getNumberOfPages(), modo, version: r.version || undefined };
            },
        },
    ];
};

module.exports.totales = totales;
