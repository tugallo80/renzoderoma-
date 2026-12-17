/**
 * Rendiciones de cuentas (functions/rendiciones/api.js): /api/rendiciones (requireAuth + lista blanca hub).
 * Kay usa el mismo módulo por kayApi (rendicion_*). Quién registra lo pone el servidor.
 */
const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const { crearAlmacen } = require("../agente/almacen");
const { atender: atenderRendicion } = require("./api");
const LIQ = require("./liquidacion");

// la liquidación cruza la rendición con la licitación: el almacén ve las dos (LIQ.RUTAS incluye las de la rendición)
const almacenRendiciones = () => crearAlmacen(admin, LIQ.RUTAS, LIQ.ARCHIVOS);
/** /api/rendiciones y Kay: liquidacion, pagar_liquidacion y pasar_pago_a_rendicion van a liquidacion.js; el resto, a api.js. */
const atender = (almacen, b, quien, via) => (LIQ.ACCIONES.includes(b && b.accion) ? LIQ.atender(almacen, b, quien) : atenderRendicion(almacen, b, quien, via));

function crearApi({ requireAuth, applyCors }) {
    return onRequest({ region: "us-central1", timeoutSeconds: 60, memory: "512MiB", invoker: "public", cors: false }, async (req, res) => {
        applyCors(req, res);
        if (req.method === "OPTIONS") return res.status(204).send("");
        if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
        const usuario = await requireAuth(req, res);
        if (!usuario) return;
        const quien = { uid: usuario.uid, rol: "dueño", nombre: usuario.name || usuario.email || null, via: "app" };
        const r = await atender(almacenRendiciones(), req.body, quien);
        res.status(r.status).json(r.cuerpo);
    });
}

module.exports = { crearApi, almacenRendiciones, atender };
