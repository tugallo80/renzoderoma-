/**
 * /api/sociedad (sociedadApi): espacio de la Sociedad Rubik × Strativa (functions/sociedad/api.js).
 * No usa requireAuth (lista blanca hub): los socios no son hub. Verifica el ID token y el rol adentro (dueño o socio).
 */
const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const { crearAlmacen } = require("../agente/almacen");
const S = require("./api");

function crearApi({ applyCors }) {
    return onRequest({ region: "us-central1", timeoutSeconds: 60, memory: "512MiB", invoker: "public", cors: false }, async (req, res) => {
        applyCors(req, res);
        if (req.method === "OPTIONS") return res.status(204).send("");
        if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
        const h = req.headers.authorization || "";
        if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Falta iniciar sesión." });
        let usuario;
        try { usuario = await admin.auth().verifyIdToken(h.slice(7).trim()); } catch (e) { return res.status(401).json({ error: "Sesión vencida: volvé a entrar." }); }
        const quien = { uid: usuario.uid, nombre: usuario.name || usuario.email || null, via: "app" };
        const r = await S.atender(crearAlmacen(admin, S.RUTAS, S.ARCHIVOS), req.body || {}, quien, { auth: admin.auth(),
            finanzas: (cid, pid) => require("../proyectos/finanzas").calcular(require("../proyectos").almacenFinanzas(), cid, pid) });
        res.status(r.status).json(r.cuerpo);
    });
}

module.exports = { crearApi };
