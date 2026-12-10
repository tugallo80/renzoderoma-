/**
 * Accesos del módulo de socio "Sociedad Rubik × Strativa" en las APIs (lo que valida el SERVIDOR, no la pantalla).
 *
 * - Dueño (lista blanca /acceso/hub): todo, como siempre.
 * - Participante del módulo (/acceso/sociedad/{uid}: socio, operativo, lector…; functions/sociedad/participantes.js):
 *   solo DENTRO de la sociedad y según sus ALCANCES (grupo → ver | editar). En cada API solo pasan las acciones de la
 *   lista, sobre clientes del espacio "sociedad", y si el alcance del grupo de esa acción lo permite. Lo global de Rubik
 *   (balances, otros clientes, contabilidad del taller) queda cerrado.
 *
 * requireAuthModulo(reglas) → función (req, res) como requireAuth, que además pone usuario.rubik_rol = "dueño" | "socio"
 *   (socio = cualquier participante del módulo; usuario.rubik_participante trae su rol y alcances).
 *   reglas: { accion: [tipo, grupo, nivel] } con tipo "cid" | "libre" | (async (cuerpo, ctx) => true|string)
 *     "cid"   → cuerpo.cid tiene que ser un cliente de la sociedad
 *     "libre" → no toca datos de un cliente (ej. la lista de trabajadores para licitar)
 *     función → validación propia (ej. requerimientos por id); devuelve true o el motivo del rechazo
 */
const admin = require("firebase-admin");
const { esHub } = require("../acceso");
const PA = require("./participantes");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CACHE_MS = 60 * 1000;
const cacheSocio = new Map();

/** El participante del módulo (rol y alcances), o null. Caché corta: un cambio de alcances vale en ≤ 1 min. */
async function participanteDe(uid, db = admin.database()) {
    if (!uid) return null;
    const c = cacheSocio.get(uid);
    if (c && c.hasta > Date.now()) return c.p;
    const p = PA.participante((await db.ref(`acceso/sociedad/${uid}`).once("value")).val());
    cacheSocio.set(uid, { p, hasta: Date.now() + CACHE_MS });
    return p;
}
const esSocio = async (uid, db) => !!(await participanteDe(uid, db));

async function espacioCliente(cid, db = admin.database()) {
    if (!ID.test(String(cid || ""))) return null;
    const v = (await db.ref(`clientes/${cid}/espacio`).once("value")).val();
    return v === "sociedad" ? "sociedad" : "rubik";
}

/** ¿Este cuerpo lo puede pedir este participante? true o el motivo del rechazo. */
async function permitidoSocio(reglas, cuerpo, ctx, participante) {
    const b = cuerpo && typeof cuerpo === "object" ? cuerpo : {};
    const regla = reglas[b.accion];
    if (!regla) return "Esa acción no está habilitada en el módulo de la sociedad.";
    const [tipo, grupo, nivel] = regla;
    if (participante && !PA.puede(participante, grupo, nivel)) return `Tu acceso no incluye ${nivel === "editar" ? "modificar" : "ver"} ${grupo}.`;
    if (tipo === "libre") return true;
    if (tipo === "cid") return (await ctx.espacioCliente(b.cid)) === "sociedad" ? true : "Ese cliente no es de la sociedad.";
    return tipo(b, ctx);
}

function requireAuthModulo(reglas, deps = {}) {
    return async (req, res) => {
        const h = req.headers.authorization || "";
        if (!h.startsWith("Bearer ")) { res.status(401).json({ error: "Falta header Authorization: Bearer <id_token>" }); return null; }
        let u;
        try { u = await (deps.verificar || ((t) => admin.auth().verifyIdToken(t)))(h.slice(7).trim()); }
        catch (e) { res.status(401).json({ error: "ID token inválido o expirado" }); return null; }
        if (await (deps.esHub || esHub)(u.uid)) { u.rubik_rol = "dueño"; return u; }
        const p = await (deps.participanteDe || participanteDe)(u.uid);
        if (p) {
            const ctx = { espacioCliente: deps.espacioCliente || espacioCliente, leer: deps.leer || ((r) => admin.database().ref(r).once("value").then((s) => s.val())) };
            const ok = await permitidoSocio(reglas, req.body, ctx, p);
            if (ok !== true) { res.status(403).json({ error: ok }); return null; }
            u.rubik_rol = "socio";
            u.rubik_participante = p;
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

// Qué puede hacer un participante en cada API (todo dentro de la sociedad): accion → [tipo, grupo, nivel].
const R = (tipo, grupo, nivel) => [tipo, grupo, nivel];
const LIC_VER = ["listar", "ver"], LIC_EDITAR = ["crear", "guardar", "agregar_items", "cambiar_item", "quitar_item", "anular_extra",
    "cambiar_monto", "cambiar_contratista", "aprobar", "contra_oferta", "terminar", "registrar_pago", "anular_pago", "agregar_extra", "anular"];
const REGLAS = {
    agente: Object.assign({ archivo: R("cid", "cotizaciones", "ver") },
        Object.fromEntries(["adjuntar", "enviar", "reintentar", "nueva", "detener"].map((a) => [a, R("cid", "cotizaciones", "editar")]))),
    proyectos: { finanzas: R("cid", "finanzas", "ver"), cambiar_estado: R("cid", "proyecto", "editar"), cambiar_monto_cierre: R("cid", "finanzas", "editar"),
        versiones: R("cid", "presupuesto", "editar") },
    compras: { registrar: R(async (b, ctx) => (b.categoria ? "Los gastos de funcionamiento son de Rubik." : (await ctx.espacioCliente(b.cid)) === "sociedad" ? true : "Las compras de un socio van a un proyecto de la sociedad."), "compras", "editar") },
    licitaciones: Object.assign({ trabajadores: R("libre", "licitaciones", "ver") },
        Object.fromEntries(LIC_VER.map((a) => [a, R("cid", "licitaciones", "ver")])),
        Object.fromEntries(LIC_EDITAR.map((a) => [a, R("cid", "licitaciones", "editar")]))),
    requerimientos: Object.assign({ crear: R(crearReqSociedad, "requerimientos", "editar"), archivo: R(reqDeSociedad, "requerimientos", "ver") },
        Object.fromEntries(["editar", "adjuntar", "anotar", "quitar", "descartar", "reabrir"].map((a) => [a, R(reqDeSociedad, "requerimientos", "editar")]))),
};

module.exports = { requireAuthModulo, permitidoSocio, esSocio, participanteDe, espacioCliente, REGLAS };
