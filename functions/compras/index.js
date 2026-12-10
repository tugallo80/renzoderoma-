/**
 * Compras (docs/sesiones/07-compras.md).
 *   comprasApi → /api/compras (HTTP, requireAuth + lista blanca hub). Kay usa el mismo módulo desde kayApi.
 * Quién registra lo pone el servidor (uid y email del token), nunca el pedido.
 */
const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const { crearAlmacen } = require("../agente/almacen");
const { atender, RUTAS, ARCHIVOS } = require("./api");

const almacenCompras = () => crearAlmacen(admin, RUTAS, ARCHIVOS);

function crearApi({ requireAuth, applyCors }) {
    // 1GiB y 300 s: paquete_contador arma el PDF con todas las facturas del mes (Tesorería → Impuestos → "PDF + Fotos")
    return onRequest({ region: "us-central1", timeoutSeconds: 300, memory: "1GiB", invoker: "public", cors: false }, async (req, res) => {
        applyCors(req, res);
        if (req.method === "OPTIONS") return res.status(204).send("");
        if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
        const usuario = await requireAuth(req, res);
        if (!usuario) return;
        const quien = { uid: usuario.uid, rol: usuario.rubik_rol || "dueño", nombre: usuario.name || usuario.email || null, via: "app" };
        if (req.body && req.body.accion === "paquete_contador") return paqueteContador(req.body, quien, res);
        const r = await atender(almacenCompras(), req.body, quien);
        res.status(r.status).json(r.cuerpo);
    });
}

/**
 * El MISMO paquete para el contador que usan el conector y Kay (functions/impuestos): Excel SIAT y PDF con todas las
 * facturas (las que están en PDF, con sus páginas originales). Solo lectura sobre los datos; solo el dueño.
 */
async function paqueteContador(b, quien, res) {
    if (quien.rol !== "dueño") return res.status(403).json({ error: "Solo el dueño arma el paquete para el contador." });
    const IMP = require("../impuestos");
    try {
        const r = await IMP.paquete(crearAlmacen(admin, IMP.RUTAS, IMP.ARCHIVOS), b);
        return res.status(200).json(r);
    } catch (e) {
        if (e instanceof IMP.ErrorImpuestos) return res.status(e.status).json({ error: e.message });
        console.error("[comprasApi] paquete_contador", e);
        return res.status(500).json({ error: "No pude armar el paquete." });
    }
}

module.exports = { crearApi, almacenCompras };
