/**
 * Sociedad Rubik × Strativa (01/12) — /api/sociedad (sociedadApi). Espacio propio de la sociedad dentro de Rubik OS:
 * sus clientes (ej. Yanbal), proyectos, requerimientos y cotizaciones. Campo `espacio` (functions/sociedad/espacio.js).
 *
 * Accesos: el dueño (lista blanca hub) ve y administra todo; los socios (/acceso/sociedad/{uid} = true) ven SOLO la sociedad,
 * por esta API (las reglas de la base no les abren nada). Contabilidad separada: todavía no (se decide la forma legal);
 * cada proyecto ya lleva su espacio para sacar resultados propios después.
 *
 *   quien                               → {rol: dueño|socio}
 *   resumen                             → clientes, proyectos (con total y cotizaciones) y requerimientos de la sociedad
 *   mover_cliente {cid, espacio, motivo?}   (dueño) respaldo en Storage + espacio en el cliente, sus proyectos, sus
 *                                           cotizaciones y sus requerimientos. No borra ni mueve rutas.
 *   migrar_strativa                     (dueño) mover_cliente STRATIVA → sociedad y lo marca como socio (es_socio)
 *   socios                              (dueño) lista de socios
 *   agregar_socio {email} · quitar_socio {uid}   (dueño)
 */
const { ESPACIOS, espacioDe } = require("./espacio");
const { venta } = require("../proyectos/finanzas");

const STRATIVA = "-OwsVUU9wnT_iVM5jQ9S";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const RUTAS = [/^clientes$/, /^clientes\/[^/]+$/, /^clientes\/[^/]+\/(espacio|es_socio|espacio_cambiado)$/, /^proyectos$/, /^proyectos\/[^/]+$/,
    /^proyectos\/[^/]+\/[^/]+\/(espacio|agente\/conversaciones_meta\/[^/]+\/espacio)$/,
    /^requerimientos$/, /^requerimientos\/[^/]+\/espacio$/, /^acceso\/sociedad(\/[^/]+)?$/, /^acceso\/hub\/[^/]+$/];
const ARCHIVOS = [/^respaldos\/sociedad\/[A-Za-z0-9_.-]+\.json$/];

class ErrorPedido extends Error { constructor(m, s) { super(m); this.status = s || 400; } }
const falla = (m, s) => { throw new ErrorPedido(m, s); };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const obj = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, v]) => v && typeof v === "object");

/** Rol de quien llama: dueño (hub) o socio. null si no tiene acceso. */
async function rolDe(almacen, uid) {
    if (!uid) return null;
    if ((await almacen.leer(`acceso/hub/${uid}`)) === true) return "dueño";
    if ((await almacen.leer(`acceso/sociedad/${uid}`)) === true) return "socio";
    return null;
}

async function resumen(almacen) {
    const [clientes, proyectos, reqs] = await Promise.all([almacen.leer("clientes"), almacen.leer("proyectos"), almacen.leer("requerimientos")]);
    const cli = {};
    obj(clientes).forEach(([cid, c]) => { if (espacioDe(c) === "sociedad") cli[cid] = c; });
    const listaProy = [];
    Object.entries(proyectos || {}).forEach(([cid, ps]) => obj(ps).forEach(([pid, p]) => {
        if (espacioDe(p, (clientes || {})[cid]) !== "sociedad") return;
        const metas = (p.agente && p.agente.conversaciones_meta) || {};
        listaProy.push({ cid, pid, cliente: ((clientes || {})[cid] || {}).nombre || cid, nombre: p.nombre || "(sin nombre)",
            estado: typeof p.estado === "string" ? p.estado : "planificacion", mes: String(p.fecha_creacion || "").slice(0, 7) || null,
            archivado: p.archivado === true, total: r2(venta(p).final), cotizaciones: Object.keys(metas).length });
    }));
    listaProy.sort((a, b) => String(b.mes || "").localeCompare(String(a.mes || "")));
    const listaReq = obj(reqs).filter(([, r]) => espacioDe(r, r.cliente && r.cliente.cid ? (clientes || {})[r.cliente.cid] : null) === "sociedad")
        .map(([id, r]) => ({ id, titulo: r.titulo || "Requerimiento", estado: r.estado || "pendiente", cliente: (r.cliente && r.cliente.nombre) || null,
            proyecto: r.proyecto_nombre || null, actualizado: r.actualizado || r.creado || null }))
        .sort((a, b) => (b.actualizado || 0) - (a.actualizado || 0));
    return {
        clientes: Object.entries(cli).map(([cid, c]) => ({ cid, nombre: c.nombre || "(sin nombre)", rubro: c.rubro || null, es_socio: c.es_socio === true,
            proyectos: listaProy.filter((p) => p.cid === cid).length })).sort((a, b) => a.nombre.localeCompare(b.nombre, "es")),
        proyectos: listaProy, requerimientos: listaReq,
        strativa_migrada: espacioDe((clientes || {})[STRATIVA]) === "sociedad",
    };
}

/** Pasa un cliente (con todo lo suyo) a un espacio. Respaldo completo antes, en Storage. Idempotente. */
async function moverCliente(almacen, b, quien, extra) {
    const cid = String(b.cid || "");
    if (!ID.test(cid)) falla("Cliente inválido.");
    const espacio = ESPACIOS.includes(b.espacio) ? b.espacio : falla(`Espacio inválido: ${ESPACIOS.join(" o ")}.`);
    const cliente = await almacen.leer(`clientes/${cid}`);
    if (!cliente) falla("No existe el cliente.", 404);
    const [proyectos, reqs] = await Promise.all([almacen.leer(`proyectos/${cid}`), almacen.leer("requerimientos")]);
    const susReqs = obj(reqs).filter(([, r]) => r.cliente && r.cliente.cid === cid);
    const ahora = almacen.ahora();
    const sello = new Date(ahora).toISOString().replace(/[:.]/g, "-");
    const respaldo = `respaldos/sociedad/${sello}-${cid}.json`;
    await almacen.subirArchivo(respaldo, Buffer.from(JSON.stringify({ fecha: ahora, por: quien, cid, cliente, proyectos: proyectos || {},
        requerimientos: Object.fromEntries(susReqs) })), "application/json");
    const m = {};
    m[`clientes/${cid}/espacio`] = espacio;
    m[`clientes/${cid}/espacio_cambiado`] = { fecha: ahora, antes: espacioDe(cliente), despues: espacio, por: quien.nombre || quien.uid || "dueño", respaldo, motivo: String(b.motivo || "").slice(0, 300) || null };
    Object.assign(m, extra || {});
    let nProy = 0, nCot = 0;
    obj(proyectos).forEach(([pid, p]) => {
        m[`proyectos/${cid}/${pid}/espacio`] = espacio; nProy++;
        Object.keys((p.agente && p.agente.conversaciones_meta) || {}).forEach((conv) => { m[`proyectos/${cid}/${pid}/agente/conversaciones_meta/${conv}/espacio`] = espacio; nCot++; });
    });
    susReqs.forEach(([id]) => { m[`requerimientos/${id}/espacio`] = espacio; });
    await almacen.actualizarVarios(m);
    return { ok: true, cid, cliente: cliente.nombre, espacio, proyectos: nProy, cotizaciones: nCot, requerimientos: susReqs.length, respaldo };
}

async function socios(almacen, auth) {
    const lista = (await almacen.leer("acceso/sociedad")) || {};
    const res = [];
    for (const uid of Object.keys(lista).filter((k) => lista[k] === true)) {
        let email = null; try { email = (await auth.getUser(uid)).email || null; } catch (e) { /* usuario borrado */ }
        res.push({ uid, email });
    }
    return { socios: res };
}

async function agregarSocio(almacen, b, auth) {
    const email = String(b.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) falla("Email inválido.");
    let u = null, creado = false;
    try { u = await auth.getUserByEmail(email); } catch (e) { if (e.code !== "auth/user-not-found") throw e; }
    if (!u) { u = await auth.createUser({ email }); creado = true; }
    if ((await almacen.leer(`acceso/hub/${u.uid}`)) === true) falla("Esa cuenta ya es del hub (ve todo).", 409);
    await almacen.escribir(`acceso/sociedad/${u.uid}`, true);
    return { ok: true, uid: u.uid, email, cuenta_nueva: creado,
        siguiente: creado ? "La cuenta es nueva: que entre a rubikbolivia.com/login.html con ese correo y toque «¿Olvidaste tu contraseña?» para crear la suya." : null };
}

async function atender(almacen, b, quien, deps) {
    try {
        const rol = await rolDe(almacen, quien && quien.uid);
        if (!rol) return { status: 403, cuerpo: { error: "Sin acceso a la sociedad." } };
        const accion = b && b.accion;
        if (accion === "quien") return { status: 200, cuerpo: { rol } };
        if (accion === "resumen") return { status: 200, cuerpo: Object.assign({ rol }, await resumen(almacen)) };
        if (rol !== "dueño") return { status: 403, cuerpo: { error: "Solo el dueño puede hacer eso." } };
        if (accion === "mover_cliente") return { status: 200, cuerpo: await moverCliente(almacen, b, quien) };
        if (accion === "migrar_strativa") {
            return { status: 200, cuerpo: await moverCliente(almacen, { cid: STRATIVA, espacio: "sociedad", motivo: "Strativa pasa de cliente a socio" }, quien,
                { [`clientes/${STRATIVA}/es_socio`]: true }) };
        }
        if (accion === "socios") return { status: 200, cuerpo: await socios(almacen, deps.auth) };
        if (accion === "agregar_socio") return { status: 200, cuerpo: await agregarSocio(almacen, b, deps.auth) };
        if (accion === "quitar_socio") {
            if (!ID.test(String(b.uid || "")) && !/^[A-Za-z0-9]{1,128}$/.test(String(b.uid || ""))) falla("Socio inválido.");
            await almacen.escribir(`acceso/sociedad/${b.uid}`, null);
            return { status: 200, cuerpo: { ok: true } };
        }
        return { status: 400, cuerpo: { error: "Acción desconocida." } };
    } catch (e) {
        if (e instanceof ErrorPedido) return { status: e.status, cuerpo: { error: e.message } };
        console.error("[sociedadApi]", e);
        return { status: 500, cuerpo: { error: "Error interno." } };
    }
}

module.exports = { atender, resumen, moverCliente, rolDe, RUTAS, ARCHIVOS, STRATIVA, ErrorPedido };
