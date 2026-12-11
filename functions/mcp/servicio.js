/**
 * Token de SERVICIO del conector MCP (sin login): para la oficina de agentes (tugallo80/oficina-rubik, función `pedido`),
 * que llama al conector desde la API de Anthropic. Ve y cotiza en TODOS los clientes, pero solo deja BORRADORES: sin
 * asignar_requerimiento (decisión del 01/12). Desde el 10/12 (Renzo) también aplica, versiona y arma el paquete del
 * contador: aplicar_al_presupuesto, activar_version y aprobar_version siguen exigiendo la confirmación dueño:<id>.
 * Docs: docs/conector-token-servicio.md.
 *
 * Formato: `Authorization: Bearer rbk_svc_<43 caracteres base64url>`. El valor vive SOLO en Secret Manager de
 * rubik-bolivia, secreto `RUBIK_MCP_TOKEN` (versión `latest`); nunca en el repo ni en la base. Se lee en cada instancia con
 * un caché de 60 s, así que:
 *   revocar = `gcloud secrets versions disable latest --secret=RUBIK_MCP_TOKEN --project=rubik-bolivia` (en ≤ 1 min)
 *   rotar   = agregar una versión nueva (la vieja deja de valer en ≤ 1 min).
 * Si el secreto no existe o no se puede leer, el token de servicio no vale (el login normal sigue igual).
 */
const crypto = require("crypto");

const PREFIJO = "rbk_svc_";
const FORMATO = /^Bearer (rbk_svc_[A-Za-z0-9_-]{32,128})$/;
const SECRETO = { proyecto: "rubik-bolivia", nombre: "RUBIK_MCP_TOKEN" };
const CACHE_MS = 60 * 1000;

const SERVICIOS = {
    oficina: {
        uid: "servicio:oficina",
        herramientas: [
            "listar_clientes", "listar_proyectos", "crear_proyecto", "abrir_cotizacion", "registrar_mensaje_del_dueno",
            "registrar_lectura_de_archivo", "buscar_base", "medicion_3d", "armar_borrador", "ver_borrador",
            "listar_requerimientos", "leer_requerimiento",
            "enviar_por_whatsapp", "enviar_por_mail",   // Kay envía; la oficina confirma con el usuario antes (functions/envios)
            "poner_imagen_item", "poner_imagen_proyecto",   // renders propios (Blender) de la oficina como imagen del ítem / portada (nunca borran)
            "cambiar_impuestos", "cambiar_entrega", "generar_pdf_presupuesto",   // condiciones y PDF del presupuesto (Kay lo manda por WhatsApp)
            "crear_cliente", "ver_presupuesto", "listar_cotizaciones", "nueva_version",   // clientes y cotizar (Kay, también desde la PC de Renzo)
            "aplicar_al_presupuesto", "activar_version", "aprobar_version",   // exigen la confirmación dueño:<id> de Renzo (la validan las herramientas)
            "proponer_apagar_items", "confirmar_propuesta", "proponer_eliminar_items", "confirmar_eliminacion",   // propuesta → sí de Renzo → confirmar (con respaldo)
            "paquete_contador",
            "ver_cobros_proyecto", "ver_saldos",   // cobros y saldos, solo lectura   // Impuestos: paquete del mes para el contador (#407)
            "guardar_en_base",   // precios que aprueba Renzo: solo materiales y mano_obra, sin reemplaza (ver acotarHerramientas)
        ],
        clientes: null,   // null = todos los clientes; un objeto {cid: nombre} lo limita a esos
    },
};

const sha = (t) => crypto.createHash("sha256").update(String(t)).digest();
const sinAcentos = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();

/** Lee la versión latest del secreto con el token de la cuenta de la Function (servidor de metadatos). null si no se puede. */
async function leerSecretoGcp() {
    const meta = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(3000) });
    if (!meta.ok) return null;
    const { access_token: tok } = await meta.json();
    const url = `https://secretmanager.googleapis.com/v1/projects/${SECRETO.proyecto}/secrets/${SECRETO.nombre}/versions/latest:access`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;   // 404: no existe · 403: sin permiso · 400 FAILED_PRECONDITION: versión deshabilitada (revocado)
    const j = await r.json();
    return Buffer.from((j.payload && j.payload.data) || "", "base64").toString("utf8").trim() || null;
}

/** Caché del secreto por instancia (60 s): una revocación vale en ≤ 1 min. */
function crearLector(leer = leerSecretoGcp, ahora = () => Date.now()) {
    let cache = { valor: null, hasta: 0 };
    return async () => {
        if (ahora() < cache.hasta) return cache.valor;
        let valor = null;
        try { valor = await leer(); } catch (e) { valor = null; }
        cache = { valor, hasta: ahora() + CACHE_MS };
        return valor;
    };
}

/** El servicio del token, o null. Solo compara hashes (tiempo constante). */
async function verificar(dep, authorization) {
    const m = FORMATO.exec(String(authorization || ""));
    if (!m || !dep.secretoServicio) return null;
    const valor = await dep.secretoServicio();
    if (!valor || !valor.startsWith(PREFIJO)) return null;
    if (!crypto.timingSafeEqual(sha(m[1]), sha(valor))) return null;
    return Object.assign({ nombre: "oficina" }, SERVICIOS.oficina);
}

const err = (t) => ({ content: [{ type: "text", text: t }], isError: true });

/** El cliente de un requerimiento es de los permitidos (por id, o por nombre si todavía no está en la app). */
function clientePermitido(svc, cliente) {
    if (!svc.clientes) return true;
    if (!cliente) return false;
    if (cliente.cid && svc.clientes[cliente.cid]) return true;
    const nom = sinAcentos(cliente.nombre || cliente.empresa);
    return !!nom && Object.values(svc.clientes).some((n) => nom.includes(sinAcentos(n)));
}

/** Las herramientas del conector, recortadas al servicio: solo la lista blanca y solo sus clientes. */
function acotarHerramientas(H, svc) {
    const permitidas = new Set(svc.herramientas);
    const defs = () => H.definiciones().filter((d) => permitidas.has(d.name));
    const conCid = new Set(defs().filter((d) => d.inputSchema && d.inputSchema.properties && d.inputSchema.properties.cid).map((d) => d.name));
    const llamar = async (almacen, uid, nombre, entrada) => {
        if (!permitidas.has(nombre)) return err(`La herramienta ${nombre} no está habilitada para este acceso.`);
        const e = entrada && typeof entrada === "object" && !Array.isArray(entrada) ? entrada : {};
        // guardar_en_base con el token de servicio: solo precios de materiales y mano de obra, nunca borrar registros
        // (reemplaza lo hace el dueño en la app). La confirmación dueño:<id> la sigue exigiendo la herramienta contra los
        // mensajes del dueño de esa conversación.
        if (nombre === "guardar_en_base") {
            if (!["materiales", "mano_obra"].includes(e.nodo)) return err("Con este acceso, guardar_en_base solo guarda materiales o mano_obra.");
            if (e.reemplaza != null && !(Array.isArray(e.reemplaza) && e.reemplaza.length === 0)) return err("Con este acceso no se pueden reemplazar (borrar) registros de la base: eso lo hace el dueño en la app.");
        }
        if (!svc.clientes) return H.llamar(almacen, uid, nombre, e);   // todos los clientes: solo la lista blanca de herramientas
        const nombres = Object.values(svc.clientes).join(", ");
        if (nombre === "listar_clientes") {
            return { content: [{ type: "text", text: JSON.stringify({ encontrados: Object.keys(svc.clientes).length,
                clientes: Object.entries(svc.clientes).map(([cid, n]) => ({ cid, nombre: n })) }) }] };
        }
        if (conCid.has(nombre) && !svc.clientes[e.cid]) return err(`Este acceso solo trabaja con el cliente ${nombres} (cid ${Object.keys(svc.clientes).join(", ")}).`);
        if (nombre === "leer_requerimiento" || nombre === "asignar_requerimiento") {
            const id = String(e.id || "");
            const r = /^[A-Za-z0-9_-]{1,64}$/.test(id) ? await almacen.leer(`requerimientos/${id}`) : null;
            if (!r || !clientePermitido(svc, r.cliente)) return err(`Ese requerimiento no es del cliente ${nombres}.`);
        }
        const res = await H.llamar(almacen, uid, nombre, e);
        if (nombre === "listar_requerimientos" && !res.isError) {
            try {
                const j = JSON.parse(res.content[0].text);
                j.requerimientos = (j.requerimientos || []).filter((r) => clientePermitido(svc, r.cliente));
                return { content: [{ type: "text", text: JSON.stringify(j) }] };
            } catch (x) { return err("No se pudo filtrar la lista de requerimientos."); }
        }
        return res;
    };
    return { definiciones: defs, llamar };
}

module.exports = { verificar, crearLector, acotarHerramientas, clientePermitido, SERVICIOS, SECRETO, PREFIJO, FORMATO };
