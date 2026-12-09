/**
 * Imágenes PROPIAS del dueño en el conector (no generadas por IA): renders de Blender hechos en la oficina o en la PC del
 * dueño, que forman parte de la cotización y de la orden de producción.
 *   poner_imagen_item      → imagen de un ítem, en el borrador (conv) y/o en el presupuesto aplicado. Si el ítem no tiene
 *                            imagen principal, queda como principal (item.img: PDF y producción); si ya tiene, se agrega
 *                            como referencia (item.cortes), salvo principal:true (la anterior pasa a cortes). Nunca se borra
 *                            ninguna: cada una queda en item.img_historial con su origen.
 *   poner_imagen_proyecto  → portada del proyecto (proyectos/{cid}/{pid}/img, la de la lista de proyectos); la anterior
 *                            queda en img_historial.
 * La imagen llega por URL https (firmada, ~15 min) o en base64; se valida (png/jpg/webp, ≤ 15 MB) y se guarda como JPG con
 * enlace de descarga, igual que aprobar_render (presupuesto/…jpg). Los renders de Gemini siguen yendo por aprobar_render.
 */
const dns = require("dns").promises;
const net = require("net");
const crypto = require("crypto");
const R = require("../agente/rutas");
const B = require("../agente/compartido/agente-borrador.js");

const MAX_BYTES = 15 * 1024 * 1024;
const ORIGENES = ["render_oficina", "dueño"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Archivos que escriben estas herramientas (se suman a ARCHIVOS_MCP). */
const ARCHIVOS = [/^presupuesto\/img_item_[A-Za-z0-9_-]+\.jpg$/, /^portadas\/proy_mcp_[A-Za-z0-9_-]+\.jpg$/];

/** Bajada de la URL (inyectable en las pruebas). */
let RED = { fetch: (...a) => fetch(...a), resolver: (h) => dns.lookup(h, { all: true }), timeoutMs: 25000, convertir: null };

const urls = (c) => (!c ? [] : Array.isArray(c) ? c.filter(Boolean) : Object.values(c).filter(Boolean));

function ipPrivada(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split(".").map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    const x = ip.toLowerCase();
    if (x.startsWith("::ffff:")) return ipPrivada(x.slice(7));
    return x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80");
}

module.exports = function crear({ falla, proyecto, acotar, RUTAS }) {
    /** Revisa que la URL sea https pública (sin usuario, ni IP, ni hosts internos). */
    async function revisarUrl(texto) {
        let u;
        try { u = new URL(String(texto)); } catch (e) { falla("url inválida"); }
        if (u.protocol !== "https:") falla("la url tiene que ser https");
        if (u.username || u.password) falla("la url no puede llevar usuario ni clave");
        const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        if (net.isIP(host) || host === "localhost" || host.endsWith(".internal") || host.endsWith(".local") || !host.includes(".")) falla("la url tiene que ser de un servidor público (no una IP ni un host interno)");
        let ips;
        try { ips = await RED.resolver(host); } catch (e) { falla(`no se encuentra el servidor ${host}`); }
        if (!ips.length || ips.some((x) => ipPrivada(x.address || x))) falla("la url apunta a una red interna");
        return u;
    }

    async function bajar(texto) {
        let u = await revisarUrl(texto);
        for (let salto = 0; salto < 4; salto++) {
            let r;
            try { r = await RED.fetch(u.href, { redirect: "manual", signal: AbortSignal.timeout(RED.timeoutMs), headers: { Accept: "image/*" } }); }
            catch (e) { falla(`no se pudo bajar la imagen (${String(e.name === "TimeoutError" ? "tardó demasiado" : e.message).slice(0, 80)})`); }
            if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { u = await revisarUrl(new URL(r.headers.get("location"), u).href); continue; }
            if (!r.ok) falla(`no se pudo bajar la imagen: HTTP ${r.status}${r.status === 403 || r.status === 400 ? " (¿venció la firma? pedí una url nueva)" : ""}`);
            if (Number(r.headers.get("content-length") || 0) > MAX_BYTES) falla("la imagen pesa más de 15 MB");
            const partes = []; let total = 0;
            if (r.body && r.body.getReader) {
                const lector = r.body.getReader();
                for (;;) {
                    const { done, value } = await lector.read();
                    if (done) break;
                    total += value.length;
                    if (total > MAX_BYTES) { try { await lector.cancel(); } catch (e) { /* nada */ } falla("la imagen pesa más de 15 MB"); }
                    partes.push(Buffer.from(value));
                }
                return Buffer.concat(partes);
            }
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length > MAX_BYTES) falla("la imagen pesa más de 15 MB");
            return buf;
        }
        falla("la url redirige demasiadas veces");
    }

    function deBase64(texto) {
        const s = String(texto).replace(/^data:image\/[a-z]+;base64,/i, "").replace(/\s+/g, "");
        if (!/^[A-Za-z0-9+/_-]+=*$/.test(s)) falla("datos_base64 no es base64 válido");
        if (Math.floor(s.length * 3 / 4) > MAX_BYTES) falla("la imagen pesa más de 15 MB");
        return Buffer.from(s, s.includes("-") || s.includes("_") ? "base64url" : "base64");
    }

    function tipoDe(buf) {
        if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
        if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
        if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
        return null;
    }

    /** Baja o decodifica, valida y convierte a JPG (como las imágenes del presupuesto). */
    async function imagen(e, lado) {
        if (!!e.url === !!e.datos_base64) falla("pasá url o datos_base64 (uno de los dos)");
        const buf = e.url ? await bajar(e.url) : deBase64(e.datos_base64);
        if (!buf.length) falla("la imagen está vacía");
        if (buf.length > MAX_BYTES) falla("la imagen pesa más de 15 MB");
        const tipo = tipoDe(buf);
        if (!tipo) falla("la imagen tiene que ser PNG, JPG o WEBP");
        try {
            if (RED.convertir) return Object.assign({ tipo, bytes: buf.length }, await RED.convertir(buf, lado));
            const sharp = require("sharp");
            const { data, info } = await sharp(buf, { failOn: "error" }).rotate().resize({ width: lado, height: lado, fit: "inside", withoutEnlargement: true })
                .flatten({ background: "#ffffff" }).jpeg({ quality: 86 }).toBuffer({ resolveWithObject: true });
            return { tipo, bytes: buf.length, jpg: data, ancho: info.width, alto: info.height };
        } catch (err) { falla(`no se pudo leer la imagen (${tipo} dañado o incompleto)`); }
    }

    const nombreDe = (e) => { const n = String(e.nombre || "").trim().slice(0, 120); if (!n) falla("falta el nombre de la imagen"); return n; };
    const origenDe = (e, def) => { const o = e.origen || def; if (!ORIGENES.includes(o)) falla(`origen: ${ORIGENES.join(" o ")}`); return o; };

    /** Pone la url en el ítem (objeto) y devuelve los cambios por campo. principal: true | false. */
    function ponerEnItem(it, url, info, principal) {
        const cambios = {};
        const hist = (Array.isArray(it.img_historial) ? it.img_historial : urls(it.img_historial)).concat([Object.assign({ url, como: principal ? "principal" : "referencia" }, info)]);
        if (principal) {
            if (it.img && it.img !== url) {
                if (Array.isArray(it.cortes) || !it.cortes) cambios.cortes = urls(it.cortes).concat([it.img]);
                else { const c = Object.assign({}, it.cortes); let n = 0; while (c["img" + n] != null) n++; c["img" + n] = it.img; cambios.cortes = c; }
            }
            cambios.img = url; cambios.img_info = info;
        } else if (Array.isArray(it.cortes) || !it.cortes) cambios.cortes = urls(it.cortes).concat([url]);
        else { const c = Object.assign({}, it.cortes); let n = 0; while (c["img" + n] != null) n++; c["img" + n] = url; cambios.cortes = c; }
        cambios.img_historial = hist;
        Object.assign(it, cambios);
        return cambios;
    }

    const P_IMG = {
        url: { type: "string", maxLength: 4000, description: "URL https de la imagen (por ejemplo, firmada por ~15 min). O datos_base64." },
        datos_base64: { type: "string", description: "La imagen en base64 (o data URL). Solo si no hay url; mejor url para imágenes grandes." },
        nombre: { type: "string", maxLength: 120, description: "Nombre de la imagen, tal como la llamó el dueño o el archivo (ej. \"stand-vista-frontal.png\")." },
    };

    return [
        {
            def: {
                name: "poner_imagen_item",
                title: "Poner una imagen propia en un ítem",
                description: "Pone como imagen de un ítem un render o foto PROPIA del dueño (Blender, hecho en la oficina o en su PC) que te dio el dueño o la oficina: forma parte de la cotización y de la orden de producción. NO para renders de Gemini (eso es aprobar_render) ni para imágenes de internet o que no te pasaron: no inventes imágenes ni elijas por tu cuenta a qué ítem va si el dueño no lo dijo. " +
                    "Con conv, va al ítem del BORRADOR (id de ver_borrador) y, si ese ítem ya está aplicado, también al presupuesto; sin conv, al ítem del PRESUPUESTO (n o id de ver_presupuesto). " +
                    "Si el ítem no tiene imagen principal, queda como principal (la del PDF y producción); si ya tiene, se agrega como referencia, salvo principal:true (la anterior pasa a referencia). Ninguna se borra: todas quedan en su historial con el origen. PNG, JPG o WEBP hasta 15 MB (se guarda como JPG).",
                inputSchema: { type: "object", properties: Object.assign({
                    cid: { type: "string", description: "Id del cliente." }, pid: { type: "string", description: "Id del proyecto." },
                    conv: { type: "string", description: "Opcional: conversación del borrador (de abrir_cotizacion). Sin conv, se usa el presupuesto aplicado." },
                    item: { type: "string", description: "Con conv: id del ítem del borrador. Sin conv: n (posición) o id del ítem del presupuesto." },
                }, P_IMG, {
                    origen: { type: "string", enum: ORIGENES, description: "render_oficina: render hecho en la oficina. dueño: imagen que pasó el dueño." },
                    principal: { type: "boolean", description: "true: que quede como imagen principal aunque el ítem ya tenga una (la anterior pasa a referencia). Solo si el dueño lo pidió." },
                }), required: ["cid", "pid", "item", "nombre", "origen"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
            },
            async correr(almacen, uid, e) {
                const conConv = !!e.conv;
                await proyecto(almacen, e, conConv, true);
                const nombre = nombreDe(e), origen = origenDe(e);
                const alA = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
                const RC = conConv ? R.raizConv(e.cid, e.pid, e.conv) : null;
                const ref = String(e.item || "").trim();
                if (!ref) falla("falta el ítem");
                // dónde está el ítem: borrador (por id) y/o presupuesto (por n o id)
                let nb = null, enB = null;
                if (conConv) {
                    const b = await alA.leer(`${RC}/borrador`);
                    if (b) { nb = B.normalizar(b); for (const c of nb.capitulos) { const x = c.items.find((i) => i.id === ref); if (x) { enB = x; break; } } }
                }
                const rutaPres = `proyectos/${e.cid}/${e.pid}/presupuesto`;
                const items = (await alA.leer(`${rutaPres}/items`)) || [];
                const claves = Array.isArray(items) ? items.map((_, i) => String(i)) : Object.keys(items).sort((a, b) => Number(a) - Number(b));
                const idP = enB ? enB.id : ref;
                const k = claves.find((c) => items[c] && ((items[c].id && items[c].id === idP) || (!enB && !conConv && c === ref)));
                const itP = k != null && items[k] && items[k].type !== "chapter" ? items[k] : null;
                if (!enB && !itP) falla(conConv ? `no hay un ítem ${ref} en el borrador de esta cotización (mirá ver_borrador)` : `no hay un ítem ${ref} en el presupuesto (mirá ver_presupuesto)`);
                const desc = (itP || enB).desc;
                const principal = e.principal === true || !(itP ? itP.img : enB.img);

                const img = await imagen(e, 2400);
                const ahora = almacen.ahora();
                const clave = almacen.nuevaClave().replace(/[^A-Za-z0-9_-]/g, "");
                const url = await almacen.subirArchivo(`presupuesto/img_item_${e.pid}_${clave}.jpg`, img.jpg, "image/jpeg", { token: crypto.randomUUID() });
                const info = { origen, nombre, fecha: ahora, por: uid, tipo_original: img.tipo, px: `${img.ancho}×${img.alto}` };
                const hecho = [];
                let respaldo;
                if (itP) {
                    const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
                    const rid = await alA.agregar(`respaldos_agente/${dia}`, { ruta: `${rutaPres}/items/${k}`, antes: JSON.stringify(itP), motivo: "poner_imagen_item (conector Claude)", conv: e.conv || null, fecha: ahora, por: uid });
                    respaldo = `respaldos_agente/${dia}/${rid}`;
                    await alA.actualizar(`${rutaPres}/items/${k}`, JSON.parse(JSON.stringify(ponerEnItem(Object.assign({}, itP), url, info, principal))));
                    hecho.push("presupuesto");
                }
                if (enB) {
                    ponerEnItem(enB, url, info, principal);
                    nb.actualizado = ahora;
                    await alA.escribir(`${RC}/borrador`, JSON.parse(JSON.stringify(nb)));
                    hecho.push("borrador");
                }
                if (RC) await alA.agregar(`${RC}/conversacion/ediciones`, { texto: `Desde Claude: imagen "${nombre}" (${origen}) en el ítem "${String(desc || "").slice(0, 80)}" como ${principal ? "principal" : "referencia"}.`.slice(0, 600), fecha: ahora });
                console.log("[rubikMcp] poner_imagen_item", JSON.stringify({ pid: e.pid, item: idP, origen, en: hecho, kb: Math.round(img.bytes / 1024) }));
                return { ok: true, item: desc, n: k != null ? Number(k) : undefined, en: hecho, como: principal ? "principal" : "referencia", img: url, origen, nombre, px: info.px,
                    imagen_anterior: principal && (itP ? itP.img : enB.img) ? "quedó como referencia (cortes)" : undefined, respaldo,
                    aviso: itP ? "Si el dueño tiene el presupuesto abierto en la app, que lo recargue." : "Está en el borrador: pasa al presupuesto al aplicarlo." };
            },
        },
        {
            def: {
                name: "poner_imagen_proyecto",
                title: "Poner la portada del proyecto",
                description: "Pone como PORTADA del proyecto (la imagen de la lista de proyectos) un render o foto propia que te dio el dueño o la oficina. No inventes ni busques imágenes. La portada anterior no se borra: queda en el historial del proyecto. PNG, JPG o WEBP hasta 15 MB (se guarda como JPG).",
                inputSchema: { type: "object", properties: Object.assign({
                    cid: { type: "string", description: "Id del cliente." }, pid: { type: "string", description: "Id del proyecto." },
                }, P_IMG, {
                    origen: { type: "string", enum: ORIGENES, description: "Por defecto dueño." },
                }), required: ["cid", "pid", "nombre"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
            },
            async correr(almacen, uid, e) {
                const nomP = await proyecto(almacen, e, false);
                const nombre = nombreDe(e), origen = origenDe(e, "dueño");
                if (!ID.test(String(e.cid)) || !ID.test(String(e.pid))) falla("cid/pid inválidos");
                const base = `proyectos/${e.cid}/${e.pid}`;
                const al = acotar(almacen, [new RegExp(`^${esc(base)}/(img|img_info|img_historial)(/.*)?$`)]);
                const img = await imagen(e, 1600);
                const ahora = almacen.ahora();
                const clave = almacen.nuevaClave().replace(/[^A-Za-z0-9_-]/g, "");
                const url = await almacen.subirArchivo(`portadas/proy_mcp_${e.pid}_${clave}.jpg`, img.jpg, "image/jpeg", { token: crypto.randomUUID() });
                const anterior = await al.leer(`${base}/img`);
                const anteriorInfo = await al.leer(`${base}/img_info`);
                if (anterior) await al.agregar(`${base}/img_historial`, Object.assign({ url: anterior, reemplazada: ahora }, anteriorInfo || {}));
                const info = { origen, nombre, fecha: ahora, por: uid, tipo_original: img.tipo, px: `${img.ancho}×${img.alto}` };
                await al.escribir(`${base}/img`, url);
                await al.escribir(`${base}/img_info`, info);
                console.log("[rubikMcp] poner_imagen_proyecto", JSON.stringify({ pid: e.pid, origen, kb: Math.round(img.bytes / 1024) }));
                return { ok: true, proyecto: nomP, img: url, origen, nombre, px: info.px, portada_anterior: anterior ? "quedó en el historial del proyecto (img_historial)" : undefined };
            },
        },
    ];
};

module.exports.ARCHIVOS = ARCHIVOS;
module.exports.MAX_BYTES = MAX_BYTES;
module.exports.configurarRed = (c) => { RED = Object.assign({}, RED, c); };
