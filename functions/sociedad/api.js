/**
 * Módulo de socio "Sociedad Rubik × Strativa" (01/12) — /api/sociedad (sociedadApi). NO es un cliente: es un espacio
 * propio que empieza vacío, con la misma estructura que Rubik (clientes → proyectos → requerimientos, cotizaciones, compras,
 * cronogramas, producción, licitaciones y finanzas del proyecto). Campo `espacio` (functions/sociedad/espacio.js).
 *
 * Accesos (los valida el servidor; ver también functions/sociedad/acceso.js y database.rules.json):
 *   dueño (hub): todo, en Rubik y en la sociedad.
 *   socio (/acceso/sociedad/{uid}): acceso total DENTRO de la sociedad, nada afuera.
 *
 *   quien · resumen · resultados · crear_cliente {nombre, rubro?, wsp?, email?} · crear_proyecto {cid, nombre}
 *   propuestas (precios que salen de facturas de socios)                               → dueño y socios
 *   aprobar_propuesta {id, precio?} · rechazar_propuesta {id, motivo?}                  → solo el dueño (nada cambia la
 *                                                                                         base sin su aprobación)
 *   socios · agregar_socio {email} · quitar_socio {uid} · mover_cliente {cid, espacio}  → solo el dueño (con respaldo)
 * STRATIVA sigue siendo cliente de Rubik (no se migra).
 */
const { ESPACIOS, espacioDe } = require("./espacio");
const { venta } = require("../proyectos/finanzas");

const STRATIVA = "-OwsVUU9wnT_iVM5jQ9S";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const RUTAS = [/^clientes$/, /^clientes\/[^/]+$/, /^clientes\/[^/]+\/(espacio|es_socio|espacio_cambiado)$/, /^proyectos$/, /^proyectos\/[^/]+(\/[^/]+)?$/,
    /^base_propuestas(\/[^/]+)?(\/(estado|resuelta))?$/, /^base_datos\/materiales\/[^/]+(\/(n|u|p|proveedor_ref|fecha_mod|falta_precio|origen))?$/, /^base_datos\/historial_cambios\/[^/]+$/,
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
        // por el diseño anterior (01/12, primera versión): si STRATIVA quedó en la sociedad, el dueño la puede devolver a Rubik
        strativa_en_sociedad: espacioDe((clientes || {})[STRATIVA]) === "sociedad",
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

const texto = (t, n) => String(t == null ? "" : t).replace(/\s+/g, " ").trim().slice(0, n);
const norm = (t) => texto(t, 200).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Cliente nuevo de la sociedad (dueño o socio). Si ya hay uno con ese nombre en la sociedad, devuelve ese. */
async function crearCliente(almacen, b, quien) {
    const nombre = texto(b.nombre, 120);
    if (nombre.length < 2) falla("Falta el nombre del cliente.");
    if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email))) falla("Email inválido.");
    const todos = (await almacen.leer("clientes")) || {};
    const igual = obj(todos).find(([, c]) => espacioDe(c) === "sociedad" && norm(c.nombre) === norm(nombre));
    if (igual) return { ok: true, creado: false, cid: igual[0], nombre: igual[1].nombre, espacio: "sociedad" };
    const ahora = new Date(almacen.ahora()).toISOString();
    const cid = await almacen.agregar("clientes", { espacio: "sociedad", nombre, rubro: texto(b.rubro, 120), wsp: texto(b.wsp, 40), email: texto(b.email, 120),
        logo: "", cover: "", fecha_creacion: ahora, fecha_mod: ahora, creado_por: quien.nombre || quien.uid || null });
    return { ok: true, creado: true, cid, nombre, espacio: "sociedad" };
}

/** Proyecto nuevo dentro de un cliente de la sociedad. */
async function crearProyecto(almacen, b) {
    const cid = String(b.cid || "");
    if (!ID.test(cid)) falla("Cliente inválido.");
    const cli = await almacen.leer(`clientes/${cid}`);
    if (!cli) falla("No existe el cliente.", 404);
    if (espacioDe(cli) !== "sociedad") falla("Ese cliente no es de la sociedad.", 403);
    const nombre = texto(b.nombre, 120);
    if (nombre.length < 2) falla("Falta el nombre del proyecto.");
    const ps = (await almacen.leer(`proyectos/${cid}`)) || {};
    const igual = obj(ps).find(([, p]) => norm(p.nombre) === norm(nombre));
    if (igual) return { ok: true, creado: false, cid, pid: igual[0], nombre: igual[1].nombre };
    const pid = await almacen.agregar(`proyectos/${cid}`, { nombre, espacio: "sociedad", estado: "cotizacion", fecha_creacion: new Date(almacen.ahora()).toISOString(), orden: Object.keys(ps).length });
    return { ok: true, creado: true, cid, pid, nombre };
}

/**
 * Resultados propios del módulo (PREPARADO, sin forma legal ni facturación fijadas): por proyecto de la sociedad, con la
 * misma fórmula de finanzas del taller (functions/proyectos/finanzas.js): venta, cobrado, costos y utilidad.
 */
async function resultados(almacen, deps) {
    const { proyectos } = await resumen(almacen);
    const filas = [];
    for (const p of proyectos) {
        try {
            const f = await deps.finanzas(p.cid, p.pid);
            filas.push({ cid: p.cid, pid: p.pid, proyecto: p.nombre, cliente: p.cliente, estado: p.estado, venta: f.venta.final, cobrado: f.cobrado.pagos_proyecto,
                costo_contratado: f.gasto.esperado, costo_pagado: f.gasto.con_pagado, utilidad_esperada: f.utilidad_esperada, utilidad_con_pagado: f.utilidad_con_pagado });
        } catch (e) { filas.push({ cid: p.cid, pid: p.pid, proyecto: p.nombre, error: e.message }); }
    }
    const suma = (k) => r2(filas.reduce((t, x) => t + (Number(x[k]) || 0), 0));
    return { proyectos: filas, total: { venta: suma("venta"), cobrado: suma("cobrado"), costo_contratado: suma("costo_contratado"), costo_pagado: suma("costo_pagado"),
        utilidad_esperada: suma("utilidad_esperada"), utilidad_con_pagado: suma("utilidad_con_pagado") },
        nota: "Utilidad a repartir entre los socios: el reparto y la forma legal/facturación todavía no están definidos." };
}

async function propuestas(almacen) {
    const todas = (await almacen.leer("base_propuestas")) || {};
    return { propuestas: obj(todas).filter(([, x]) => x.estado === "pendiente").map(([id, x]) => Object.assign({ id }, x)).sort((a, z) => (z.creado || 0) - (a.creado || 0)) };
}

async function resolverPropuesta(almacen, b, quien, aprobar) {
    const id = String(b.id || "");
    if (!ID.test(id)) falla("Propuesta inválida.");
    const x = await almacen.leer(`base_propuestas/${id}`);
    if (!x) falla("No existe la propuesta.", 404);
    if (x.estado !== "pendiente") return { ok: true, ya_estaba: x.estado };
    const ahora = almacen.ahora();
    const m = { [`base_propuestas/${id}/estado`]: aprobar ? "aprobada" : "rechazada",
        [`base_propuestas/${id}/resuelta`]: { fecha: ahora, por: quien.nombre || quien.uid || "dueño", motivo: texto(b.motivo, 300) || null } };
    if (aprobar) {
        const precio = b.precio != null ? Number(b.precio) : Number(x.precio_nuevo);
        if (!(precio > 0)) falla("Precio inválido.");
        const clave = String(x.material_clave || "");
        if (!/^[^.#$[\]/]{1,80}$/.test(clave)) falla("Material inválido.");
        const mb = `base_datos/materiales/${clave}`;
        const previo = await almacen.leer(mb);
        if (!previo) { m[`${mb}/n`] = x.material || clave; m[`${mb}/u`] = x.unidad || "und"; m[`${mb}/origen`] = "sociedad"; }
        m[`${mb}/p`] = precio; m[`${mb}/proveedor_ref`] = x.proveedor || null; m[`${mb}/fecha_mod`] = ahora; m[`${mb}/falta_precio`] = null;
        m[`base_datos/historial_cambios/${almacen.nuevaClave()}`] = { ruta: mb, que: "propuesta de la sociedad aprobada por el dueño", cambios: { p: { antes: previo && previo.p != null ? previo.p : null, despues: precio } },
            fecha: ahora, por: quien.nombre || quien.uid || "dueño", propuesta: id, compra_id: x.compra_id || null };
    }
    await almacen.actualizarVarios(m);
    return { ok: true, id, estado: aprobar ? "aprobada" : "rechazada" };
}

async function atender(almacen, b, quien, deps) {
    try {
        const rol = await rolDe(almacen, quien && quien.uid);
        if (!rol) return { status: 403, cuerpo: { error: "Sin acceso a la sociedad." } };
        const accion = b && b.accion;
        if (accion === "quien") return { status: 200, cuerpo: { rol } };
        if (accion === "resumen") return { status: 200, cuerpo: Object.assign({ rol }, await resumen(almacen)) };
        if (accion === "crear_cliente") return { status: 200, cuerpo: await crearCliente(almacen, b, quien) };
        if (accion === "crear_proyecto") return { status: 200, cuerpo: await crearProyecto(almacen, b) };
        if (accion === "resultados") return { status: 200, cuerpo: await resultados(almacen, deps) };
        if (accion === "propuestas") return { status: 200, cuerpo: await propuestas(almacen) };
        if (rol !== "dueño") return { status: 403, cuerpo: { error: "Solo el dueño puede hacer eso." } };
        if (accion === "aprobar_propuesta") return { status: 200, cuerpo: await resolverPropuesta(almacen, b, quien, true) };
        if (accion === "rechazar_propuesta") return { status: 200, cuerpo: await resolverPropuesta(almacen, b, quien, false) };
        if (accion === "mover_cliente") return { status: 200, cuerpo: await moverCliente(almacen, b, quien) };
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
