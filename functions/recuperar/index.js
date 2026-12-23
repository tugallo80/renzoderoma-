/**
 * /api/recuperar — recuperar comprobantes de un chat de WhatsApp exportado (functions/recuperar/api.js).
 * Para pegar una foto usa las operaciones de cada módulo con su propio almacén (mismas reglas y avisos).
 */
const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const { crearAlmacen } = require("../agente/almacen");
const { atender, RUTAS, ARCHIVOS } = require("./api");
const { lectorClaude, proponerClaude } = require("./lector");

function modulosPara(quien) {
    const { almacenCompras } = require("../compras");
    const Compras = require("../compras/api");
    const { almacenLicitaciones } = require("../licitaciones");
    const Lic = require("../licitaciones/api");
    const Rend = require("../rendiciones");
    return {
        compras: (b) => Compras.atender(almacenCompras(), b, quien),
        licitaciones: (b) => Lic.atender(almacenLicitaciones(), b, quien),
        rendiciones: (b) => Rend.atender(Rend.almacenRendiciones(), b, quien),
    };
}

/** Lo mismo que la API, para el conector (MCP): la IA solo se usa en "leer". */
function servicio(anthropicKey, quien) {
    return (b) => atender(crearAlmacen(admin, RUTAS, ARCHIVOS), b, quien, { leer: lectorClaude(anthropicKey), proponer: proponerClaude(anthropicKey), modulos: modulosPara(quien) });
}

function crearApi({ requireAuth, applyCors, ANTHROPIC_API_KEY }) {
    return onRequest({ region: "us-central1", timeoutSeconds: 120, memory: "512MiB", invoker: "public", cors: false, secrets: [ANTHROPIC_API_KEY] }, async (req, res) => {
        applyCors(req, res);
        if (req.method === "OPTIONS") return res.status(204).send("");
        if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
        const usuario = await requireAuth(req, res);
        if (!usuario) return;
        const quien = { uid: usuario.uid, rol: usuario.rubik_rol || "dueño", nombre: usuario.name || usuario.email || null, via: "app" };
        if (quien.rol !== "dueño") return res.status(403).json({ error: "Solo el dueño recupera comprobantes." });
        const r = await servicio(ANTHROPIC_API_KEY.value(), quien)(req.body);
        res.status(r.status).json(r.cuerpo);
    });
}

module.exports = { crearApi, servicio, modulosPara };
