/**
 * Accesos del módulo de socio "Sociedad Rubik × Strativa" en las APIs (lo que valida el SERVIDOR, no la pantalla).
 *
 * - Dueño (lista blanca /acceso/hub): todo, como siempre.
 * - Socio (/acceso/sociedad/{uid} = true): acceso TOTAL dentro del módulo y NADA afuera. En cada API solo pasan las
 *   acciones de la lista, y solo sobre clientes del espacio "sociedad" (clientes/{cid}/espacio). Lo global de Rubik
 *   (balances, otros clientes, contabilidad del taller) queda cerrado.
 *
 * requireAuthModulo(reglas) → función (req, res) como requireAuth, que además pone usuario.rubik_rol = "dueño" | "socio".
 *   reglas: { accion: "cid" | "libre" | (async (cuerpo, ctx) => true|string) }
 *     "cid"   → cuerpo.cid tiene que ser un cliente de la sociedad
 *     "libre" → no toca datos de un cliente (ej. la lista de trabajadores para licitar)
 *     función → validación propia (ej. requerimientos por id); devuelve true o el motivo del rechazo
 */
const admin = require("firebase-admin");
const { esHub } = require("../acceso");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CACHE_MS = 60 * 1000;
const cacheSocio = new Map();

async function esSocio(uid, db = admin.database()) {
    if (!uid) return false;
    const c = cacheSocio.get(uid);
    if (c && c.hasta > Date.now()) return c.ok;
    const ok = (await db.ref(`acceso/sociedad/${uid}`).once("value")).val() === true;
    cacheSocio.set(uid, { ok, hasta: Date.now() + CACHE_MS });
    return ok;
}

async function espacioCliente(cid, db = admin.database()) {
    if (!ID.test(String(cid || ""))) return null;
    const v = (await db.ref(`clientes/${cid}/espacio`).once("value")).val();
    return v === "sociedad" ? "sociedad" : "rubik";
}

/** ¿Este cuerpo lo puede pedir un socio? true o el motivo del rechazo. */
async function permitidoSocio(reglas, cuerpo, ctx) {
    const b = cuerpo && typeof cuerpo === "object" ? cuerpo : {};
    const regla = reglas[b.accion];
    if (!regla) return "Esa acción no está habilitada en el módulo de la sociedad.";
    if (regla === "libre") return true;
    if (regla === "cid") return (await ctx.espacioCliente(b.cid)) === "sociedad" ? true : "Ese cliente no es de la sociedad.";
    return regla(b, ctx);
}

function requireAuthModulo(reglas, deps = {}) {
    return async (req, res) => {
        const h = req.headers.authorization || "";
        if (!h.startsWith("Bearer ")) { res.status(401).json({ error: "Falta header Authorization: Bearer <id_token>" }); return null; }
        let u;
        try { u = await (deps.verificar || ((t) => admin.auth().verifyIdToken(t)))(h.slice(7).trim()); }
        catch (e) { res.status(401).json({ error: "ID token inválido o expirado" }); return null; }
        if (await (deps.esHub || esHub)(u.uid)) { u.rubik_rol = "dueño"; return u; }
        if (await (deps.esSocio || esSocio)(u.uid)) {
            const ctx = { espacioCliente: deps.espacioCliente || espacioCliente, leer: deps.leer || ((r) => admin.database().ref(r).once("value").then((s) => s.val())) };
            const ok = await permitidoSocio(reglas, req.body, ctx);
            if (ok !== true) { res.status(403).json({ error: ok }); return null; }
            u.rubik_rol = "socio";
            return u;
        }
        res.status(403).json({ error: "Usuario sin acceso" });
        return null;
    };
}

/** Requerimientos: un socio solo toca los del espacio sociedad (y los nuevos nacen ahí). */
const reqDeSociedad = async (b, ctx) => {
    if (!ID.test(String(b.id || ""))) return "Requerimiento inválido.";
    if (b.espacio != null && b.espacio !== "sociedad") return "Un socio no puede sacar un requerimiento de la sociedad.";
    if (b.cliente && b.cliente.cid && (await ctx.espacioCliente(b.cliente.cid)) !== "sociedad") return "Ese cliente no es de la sociedad.";
    return (await ctx.leer(`requerimientos/${b.id}/espacio`)) === "sociedad" ? true : "Ese requerimiento no es de la sociedad.";
};
const crearReqSociedad = async (b, ctx) => {
    if (b.cliente && b.cliente.cid && (await ctx.espacioCliente(b.cliente.cid)) !== "sociedad") return "Ese cliente no es de la sociedad.";
    b.espacio = "sociedad";   // lo que crea un socio nace en la sociedad
    return true;
};

// Qué puede hacer un socio en cada API (todo dentro de la sociedad).
const REGLAS = {
    agente: Object.fromEntries(["adjuntar", "enviar", "reintentar", "nueva", "detener", "archivo"].map((a) => [a, "cid"])),
    proyectos: { finanzas: "cid", cambiar_estado: "cid", cambiar_monto_cierre: "cid" },
    compras: { registrar: async (b, ctx) => (b.categoria ? "Los gastos de funcionamiento son de Rubik." : (await ctx.espacioCliente(b.cid)) === "sociedad" ? true : "Las compras de un socio van a un proyecto de la sociedad.") },
    licitaciones: Object.assign({ trabajadores: "libre" }, Object.fromEntries(["listar", "ver", "crear", "guardar", "agregar_items", "cambiar_item", "quitar_item", "anular_extra",
        "cambiar_monto", "cambiar_contratista", "aprobar", "contra_oferta", "terminar", "registrar_pago", "anular_pago", "agregar_extra", "anular"].map((a) => [a, "cid"]))),
    requerimientos: Object.assign({ crear: crearReqSociedad },
        Object.fromEntries(["editar", "adjuntar", "anotar", "quitar", "archivo", "descartar", "reabrir"].map((a) => [a, reqDeSociedad]))),
};

module.exports = { requireAuthModulo, permitidoSocio, esSocio, espacioCliente, REGLAS };
