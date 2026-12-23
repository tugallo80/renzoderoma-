/**
 * API de Kay — el nexo entre Kay (app personal, proyecto desarrollo-personal-a831d)
 * y Rubik OS. Detalle completo en docs/integracion-kay-trabajo.md.
 *
 * Kay NUNCA toca la base de datos de Rubik: solo pide acciones por nombre y la
 * lógica de negocio vive acá. Para sumar una función nueva alcanza con agregar
 * una entrada a ACCIONES (y la herramienta correspondiente del lado de Kay).
 *
 * Seguridad (dos capas, sin claves compartidas):
 *   1. Cloud Run solo deja pasar requests con un token de identidad de Google
 *      de la cuenta de servicio de Kay (`invoker: [KAY_SA]`, lo aplica el deploy).
 *   2. Acá se vuelve a verificar el mismo token (header X-Kay-Token, que Google
 *      no modifica — al Authorization le saca la firma): firma, audiencia y email.
 *      Protege aunque alguien deje la función pública por error.
 * Del lado de Kay, solo la sesión de Renzo puede disparar estas llamadas.
 */

const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
// La bandeja de comprobantes lee cada foto con la IA (mismo lector y misma clave que Recuperar comprobantes).
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const { OAuth2Client, GoogleAuth } = require("google-auth-library");

// Cuenta con la que corren las Cloud Functions de Kay (compute por defecto de Gen2).
const KAY_SA = "65148659111-compute@developer.gserviceaccount.com";
const URL_API = "https://us-central1-rubik-bolivia.cloudfunctions.net/kayApi";
const DB_URL = "https://rubik-bolivia-default-rtdb.firebaseio.com";

const oauthClient = new OAuth2Client();
const googleAuth = new GoogleAuth({
    scopes: [
        "https://www.googleapis.com/auth/firebase.database",
        "https://www.googleapis.com/auth/userinfo.email",
    ],
});

async function verificarKay(req) {
    const token = String(req.headers["x-kay-token"] || "").trim();
    if (!token) return false;
    try {
        const ticket = await oauthClient.verifyIdToken({ idToken: token, audience: URL_API });
        const p = ticket.getPayload();
        return p.email === KAY_SA && p.email_verified === true;
    } catch (e) {
        console.warn("[kayApi] token rechazado:", e.message);
        return false;
    }
}

// ── Lectura liviana de Realtime Database ──────────────────────────────────────
// /proyectos/$cid/$pid guarda también presupuesto, APU, gantt, etc. — leerlo con
// el Admin SDK bajaría todo. La REST API con ?shallow=true devuelve solo los
// valores simples de un nodo (nombre, estado, fecha...) y `true` para los hijos.
async function leerRest(ruta, shallow = true) {
    const token = await googleAuth.getAccessToken();
    const r = await fetch(`${DB_URL}/${ruta}.json${shallow ? "?shallow=true" : ""}`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) throw new Error(`RTDB ${r.status} leyendo ${ruta}`);
    return r.json();
}
const leerShallow = async (ruta) => (await leerRest(ruta)) || {};

// Corre fn sobre items con un máximo de `limite` en paralelo.
async function mapConLimite(items, limite, fn) {
    const out = new Array(items.length);
    let i = 0;
    async function trabajador() {
        while (i < items.length) {
            const idx = i++;
            out[idx] = await fn(items[idx]);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limite, items.length) }, trabajador));
    return out;
}

// ── Conector de Claude (mismas herramientas, mismo código y mismas rutas permitidas) ──
// Kay (modo dueño por WhatsApp) usa las herramientas del conector MCP "Rubik" en vez de lecturas propias:
// así sabe lo mismo que Claude. Corren con el usuario hub del dueño (por su email) y el almacén del
// conector (functions/mcp/index.js → RUTAS_MCP). Etapa 1: solo las de lectura (readOnlyHint).
const EMAIL_DUENO = "renzoderoma@gmail.com";
// Devuelven imágenes grandes o son de prueba: no sirven por WhatsApp.
const HERRAMIENTAS_EXCLUIDAS = new Set(["prueba_imagen", "ver_render"]);
let contextoConector = null;
async function conector() {
    if (contextoConector) return contextoConector;
    const admin = require("firebase-admin");
    const H = require("./mcp/herramientas");
    const M = require("./mcp");
    const { crearAlmacen } = require("./agente/almacen");
    const { esHub } = require("./acceso");
    const u = await admin.auth().getUserByEmail(EMAIL_DUENO);
    if (!(await esHub(u.uid))) throw new Error("el dueño no está en la lista blanca hub");
    contextoConector = { H, uid: u.uid, almacen: crearAlmacen(admin, M.RUTAS_MCP, M.ARCHIVOS_MCP, M.ARCHIVOS_MCP_LECTURA) };
    return contextoConector;
}
// Escritura (docs/sesiones/08-operaciones-kay.md): solo estas, con registrado_por; Kay pide el sí del dueño antes de cada una.
// adjuntar_comprobante (23/12): pegar la foto que faltaba (compra, pago o rendición) con comprobante_ref de la bandeja.
const ESCRITURA_KAY = new Set(["modificar_licitacion", "crear_licitacion", "cambiar_estado_proyecto", "cambiar_monto_cierre", "registrar_trabajador", "editar_trabajador", "crear_cliente", "adjuntar_comprobante"]);
/** Movimientos de plata por el conector: desde WhatsApp van con su comprobante (comprobante_ref) o con sin_comprobante: true. */
const esPagoSinComprobante = (nombre, a) => nombre === "modificar_licitacion" && a.operacion === "registrar_pago" && !a.comprobante_ref && !a.foto && a.sin_comprobante !== true;
const esEscritura = (d) => d && ESCRITURA_KAY.has(d.name) && d.annotations && d.annotations.readOnlyHint === false;
const permitida = (d) => d && !HERRAMIENTAS_EXCLUIDAS.has(d.name) && d.annotations && (d.annotations.readOnlyHint === true || esEscritura(d));

async function herramientasConector() {
    const { H } = await conector();
    return {
        herramientas: H.definiciones().filter(permitida).map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema,
            annotations: { readOnlyHint: d.annotations.readOnlyHint === true } })),
    };
}

async function usarConector(params) {
    const { H, uid, almacen } = await conector();
    const nombre = String(params.nombre || "");
    const def = H.definiciones().find((d) => d.name === nombre);
    if (!permitida(def)) return { error: true, texto: `Herramienta no permitida: ${nombre}` };
    const args = params.args && typeof params.args === "object" ? Object.assign({}, params.args) : {};
    if (esEscritura(def)) {
        // escritura: siempre con quién la pide (va al historial); la vía la pone el servidor
        const rp = args.registrado_por && typeof args.registrado_por === "object" ? args.registrado_por : (params.registrado_por || null);
        if (!rp || !rp.rol || !rp.nombre) return { error: true, texto: "Falta registrado_por {rol, nombre, telefono} para modificar." };
        args.registrado_por = { rol: String(rp.rol), nombre: String(rp.nombre), telefono: rp.telefono ? String(rp.telefono) : undefined, via: "whatsapp" };
        console.log(`[kayApi] usar_conector ${nombre} ${args.operacion || ""} por ${args.registrado_por.rol}`);
        if (esPagoSinComprobante(nombre, args)) return { error: true, texto: "Falta el comprobante del pago: pasá comprobante (la etiqueta de la foto que mandó el dueño). Si el dueño dice que no hay comprobante, repetí con sin_comprobante: true." };
    }
    const r = await H.llamar(almacen, uid, nombre, args);
    const contenido = Array.isArray(r.content) ? r.content : [];
    const imagenes = contenido.filter((c) => c.type === "image").length;
    return {
        error: !!r.isError,
        texto: contenido.filter((c) => c.type === "text").map((c) => c.text).join("\n").slice(0, 60000),
        ...(imagenes ? { imagenes_omitidas: imagenes } : {}),
    };
}

// Requerimientos desde WhatsApp (etapa 2): la misma API de la app (requerimientos/api.js → atender), con el
// usuario hub del dueño. Solo crear, editar y adjuntar (pdf o imagen); Kay confirma con el dueño antes.
async function requerimiento(params) {
    const { uid } = await conector();
    const admin = require("firebase-admin");
    const REQ = require("./requerimientos/api");
    const { crearAlmacen } = require("./agente/almacen");
    const accion = String(params.accion || "");
    if (!["crear", "editar", "adjuntar"].includes(accion)) return { error: true, texto: `Acción no permitida: ${accion}` };
    if (accion === "adjuntar" && !["pdf", "imagen"].includes(params.tipo)) return { error: true, texto: "Solo se adjuntan PDF o imágenes." };
    const r = await REQ.atender(crearAlmacen(admin, REQ.RUTAS, REQ.ARCHIVOS), { ...params, accion }, uid);
    console.log(`[kayApi] requerimiento ${accion}: ${r.status}`);
    return r.status === 200 ? { error: false, ...r.cuerpo } : { error: true, texto: (r.cuerpo && r.cuerpo.error) || `Error ${r.status}` };
}

// ── Cotizar desde WhatsApp (etapa 3) ──
// El mismo circuito que Claude con el conector: cliente → proyecto → conversación nueva del Agente IA →
// mensaje del dueño (confirmación) → asignar_requerimiento (copia los adjuntos) → turno del Agente IA
// (agente/api.js → enviar, que encola en /agente_cola; lo corre agenteTurno con Claude).
async function herramienta(nombre, args) {
    const { H, uid, almacen } = await conector();
    const r = await H.llamar(almacen, uid, nombre, args);
    const texto = (r.content || []).filter((c) => c.type === "text").map((c) => c.text)[0] || "";
    if (r.isError) throw new Error(`${nombre}: ${texto.slice(0, 300)}`);
    try { return JSON.parse(texto); } catch { return { texto }; }
}
function almacenAgente() {
    const admin = require("firebase-admin");
    const { crearAlmacen } = require("./agente/almacen");
    return crearAlmacen(admin);
}

async function cotizarRequerimiento(params) {
    const { uid, almacen } = await conector();
    const id = String(params.id || "");
    if (!ID_RTDB.test(id)) return { error: true, texto: "Falta el id del requerimiento." };
    const req = await almacen.leer(`requerimientos/${id}`);
    if (!req) return { error: true, texto: "No existe ese requerimiento." };
    if (req.estado === "descartado") return { error: true, texto: "El requerimiento está descartado." };
    const nota = String(params.nota || "").trim().slice(0, 2000);
    let cid = params.cid || (req.cliente && req.cliente.cid) || req.cid;
    let pid = params.pid || req.pid;
    if (!cid) {
        const nombre = String(params.cliente_nombre || (req.cliente && req.cliente.nombre) || "").trim();
        if (!nombre) return { error: true, texto: "El requerimiento no tiene cliente: decime de qué cliente es." };
        const c = await herramienta("crear_cliente", { nombre, espacio: req.espacio === "sociedad" ? "sociedad" : "rubik" });   // el cliente nuevo queda en el espacio del pedido
        cid = c.cid || (c.ya_existe && c.ya_existe.cid);
    }
    if (!pid) {
        const p = await herramienta("crear_proyecto", { cid, nombre: String(params.proyecto_nombre || req.titulo || "Proyecto desde WhatsApp").slice(0, 120) });
        pid = p.pid || (p.ya_existe && p.ya_existe.pid);
    }
    if (!ID_RTDB.test(String(cid)) || !ID_RTDB.test(String(pid))) return { error: true, texto: "No pude armar el cliente o el proyecto." };
    const ab = await herramienta("abrir_cotizacion", { cid, pid, titulo: `WhatsApp: ${String(req.titulo || "cotización").slice(0, 45)}` });
    const conv = ab.conv;
    const conf = await herramienta("registrar_mensaje_del_dueno", { cid, pid, conv, texto: `(Por WhatsApp, a Kay) Cotizá el requerimiento ${id}.${nota ? ` ${nota}` : ""}` });
    const asig = await herramienta("asignar_requerimiento", { id, cid, pid, conv, confirmacion: conf.origen });
    const adjuntos = Object.values(asig.adjuntos || {}).map((a) => a && a.adjunto).filter(Boolean);
    const API = require("./agente/api");
    const env = await API.enviar(almacenAgente(), {
        cid, pid, conv, adjuntos,
        texto: `Cotizá el requerimiento ${id} (${req.titulo || ""}), que está en esta conversación con sus adjuntos. Lo pidió el dueño por WhatsApp.${nota ? ` Nota del dueño: ${nota}` : ""} Armá el borrador con la base de precios; lo que no esté claro, dejalo como supuesto o "por confirmar" y preguntame lo indispensable en una sola ronda.`,
    }, uid);
    console.log(`[kayApi] cotizar ${id}: ${cid}/${pid}/${conv} turno ${env.turno}`);
    return { error: false, cid, pid, conv, turno: env.turno, proyecto: asig.proyecto || ab.proyecto, adjuntos: adjuntos.length };
}

// Estado del turno del Agente IA en esa conversación y, si terminó, el borrador y su último mensaje.
async function estadoCotizacion(params) {
    const { cid, pid, conv } = params;
    if (![cid, pid, conv].every((x) => ID_RTDB.test(String(x || "")))) return { error: true, texto: "Faltan cid, pid o conv." };
    const R = require("./agente/rutas");
    const al = almacenAgente();
    const est = (await al.leer(`${R.RAIZ(cid, pid)}/estado`)) || {};
    const fase = est.conv && est.conv !== conv ? "listo" : est.fase || "en_cola";
    const salida = { error: false, fase, texto: est.texto || "" };
    if (["listo", "esperando_dueno", "tope", "error"].includes(fase)) {
        const msgs = (await al.leer(`${R.raizConv(cid, pid, conv)}/conversacion/mensajes`)) || {};
        const ultimo = Object.keys(msgs).sort().reverse().map((k) => msgs[k]).find((m) => m && m.rol !== "dueno" && m.rol !== "aviso");
        if (ultimo) salida.ultimo_mensaje = String(ultimo.texto || "").slice(0, 3000);
        try { salida.borrador = await herramienta("ver_borrador", { cid, pid, conv }); } catch (e) { salida.borrador = null; }
    }
    return salida;
}

// El dueño le contesta al Agente IA (cuando pregunta algo) o le pide un cambio: otro turno en la misma conversación.
async function mensajeAgente(params) {
    const { uid } = await conector();
    const { cid, pid, conv } = params;
    const texto = String(params.texto || "").trim().slice(0, 4000);
    if (![cid, pid, conv].every((x) => ID_RTDB.test(String(x || ""))) || !texto) return { error: true, texto: "Faltan datos." };
    const API = require("./agente/api");
    const env = await API.enviar(almacenAgente(), { cid, pid, conv, texto: `(Por WhatsApp) ${texto}` }, uid);
    return { error: false, turno: env.turno };
}

// Proyectos de todos los clientes, leídos como el conector (Admin SDK), solo los campos simples.
async function proyectosDeTodos() {
    const { almacen } = await conector();
    const clientes = (await almacen.leer("clientes")) || {};
    const cids = Object.keys(clientes).filter((k) => clientes[k] && typeof clientes[k] === "object");
    const porCliente = await mapConLimite(cids, 6, async (cid) => {
        const ps = (await almacen.leer(`proyectos/${cid}`).catch(() => null)) || {};
        const cliente = clientes[cid].empresa || clientes[cid].nombre || "Sin cliente";
        return Object.keys(ps)
            .filter((pid) => ps[pid] && typeof ps[pid] === "object" && typeof ps[pid].nombre === "string")
            .map((pid) => ({
                cid, pid, cliente, nombre: ps[pid].nombre, estado: typeof ps[pid].estado === "string" ? ps[pid].estado : "planificacion",
                fecha: typeof ps[pid].fecha_creacion === "string" ? ps[pid].fecha_creacion.slice(0, 10) : null, tipo: ps[pid].tipo || null,
                archivado: ps[pid].archivado === true || undefined,
            }));
    });
    const todos = porCliente.flat();
    console.log(`[kayApi] proyectos: clientes=${cids.length} proyectos=${todos.length}`);
    return { todos, clientesLeidos: cids.length };
}

// ── Acciones ──────────────────────────────────────────────────────────────────

// Ciclo de vida de un proyecto (cliente-view.html, interno/dashboard.html,
// index.html): requerimiento → cotizacion → propuesta_enviada → negociando →
// contrato_firmado → planificacion → produccion → entregado (o cancelado).
// Activo = todo lo que no terminó. Sin estado se muestra como "Planificación".
const ESTADOS_TERMINADOS = new Set(["entregado", "cerrado", "cancelado"]);

async function listarProyectosActivos() {
    const { todos, clientesLeidos } = await proyectosDeTodos();
    const proyectos = todos
        .filter((p) => !p.archivado && !ESTADOS_TERMINADOS.has(p.estado))   // archivados: proyectos viejos que el dueño guardó
        .sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""))
        .map(({ cid, pid, archivado, ...p }) => p);
    const terminados = {};
    for (const p of todos) if (!p.archivado && ESTADOS_TERMINADOS.has(p.estado)) terminados[p.estado] = (terminados[p.estado] || 0) + 1;
    const archivados = todos.filter((p) => p.archivado).length;
    return { total: proyectos.length, proyectos, terminados, archivados, clientesLeidos };
}

// ── Detalle de proyectos (Kay recepcionista en modo dueño, por WhatsApp) ──────

const sinAcentos = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
const ID_RTDB = /^[A-Za-z0-9_-]{1,64}$/;
const r2 = (n) => Math.round(n * 100) / 100;
const listaDe = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []).filter(Boolean);
const nombreCliente = async (cid) => {
    const [empresa, nombre] = await Promise.all([
        leerRest(`clientes/${cid}/empresa`, false).catch(() => null),
        leerRest(`clientes/${cid}/nombre`, false).catch(() => null),
    ]);
    return [empresa, nombre].find((n) => typeof n === "string" && n) || "Sin cliente";
};

// Busca proyectos por nombre del proyecto o del cliente (todos los estados).
async function buscarProyecto(params) {
    const q = sinAcentos(params.texto).slice(0, 80);
    if (q.length < 2) throw new Error("texto muy corto");
    const { todos } = await proyectosDeTodos();
    const proyectos = todos
        .filter((p) => sinAcentos(p.cliente).includes(q) || sinAcentos(p.nombre).includes(q))
        .sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""))
        .slice(0, 10)
        .map(({ tipo, ...p }) => p);
    return { total: proyectos.length, proyectos };
}

// Estado, plata y avance de un proyecto (de buscar_proyecto: cid + pid). Solo lectura.
async function detalleProyecto(params) {
    const { cid, pid } = params;
    if (!ID_RTDB.test(String(cid || "")) || !ID_RTDB.test(String(pid || ""))) throw new Error("cid/pid inválidos");
    const base = `proyectos/${cid}/${pid}`;
    const [simple, cliente, pres, versiones, gantt, pagos] = await Promise.all([
        conector().then(({ almacen }) => almacen.leer(base)).then((v) => v || {}),
        nombreCliente(cid),
        leerRest(`${base}/presupuesto/items`, false).catch(() => null),
        leerRest(`${base}/presupuesto/versiones`, false).catch(() => null),
        leerRest(`${base}/gantt`, false).catch(() => null),
        leerRest(`${base}/pagos`, false).catch(() => null),
    ]);
    if (typeof simple.nombre !== "string") throw new Error("no existe ese proyecto");
    // Solo la versión de trabajo del presupuesto (aprobada, o la activa; sin versiones = todo, como siempre).
    // posiciones: los ítems por su índice real en presupuesto/items (el cronograma apunta por índice).
    const Versiones = require("./agente/compartido/versiones.js");
    const posiciones = Versiones.comoLista(pres);
    const trabajo = Versiones.enTrabajo({ items: posiciones, versiones });
    const items = trabajo.filas.map((f) => f.item).filter((x) => x && typeof x === "object");
    let total = 0;
    let nItems = 0;
    const capitulos = [];
    for (const x of items) {
        if (x.type === "chapter") { if (x.name) capitulos.push(String(x.name)); continue; }
        nItems++;
        if (x.activo !== false) total += (parseFloat(x.pu) || 0) * (parseFloat(x.cant) || 0);
    }
    const hoy = new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 10); // Bolivia
    const tareas = [];
    const gItems = gantt && typeof gantt === "object" ? gantt : {};
    Object.keys(gItems).forEach((idx) => {
        const g = gItems[idx];
        if (!g || !g.subtasks) return;
        const it = posiciones[Number(idx)];
        if (it && trabajo.vids[Number(idx)] !== trabajo.vid) return;   // tarea de un ítem de otra versión
        Object.values(g.subtasks).forEach((t) => {
            if (!t) return;
            tareas.push({
                item: (it && it.desc) || null, tarea: t.name || null,
                inicio: typeof t.start === "string" ? t.start.slice(0, 10) : null,
                fin: typeof t.end === "string" ? t.end.slice(0, 10) : null,
                avance: parseInt(t.progress || 0, 10) || 0,
            });
        });
    });
    const avance = tareas.length ? Math.round(tareas.reduce((a, t) => a + t.avance, 0) / tareas.length) : null;
    const atrasadas = tareas.filter((t) => t.fin && t.fin < hoy && t.avance < 100).slice(0, 5);
    const proximas = tareas.filter((t) => t.avance < 100 && (!t.fin || t.fin >= hoy))
        .sort((a, b) => (a.inicio || a.fin || "9").localeCompare(b.inicio || b.fin || "9")).slice(0, 5);
    const listaPagos = listaDe(pagos).filter((p) => parseFloat(p.monto) > 0)
        .map((p) => ({ monto: r2(parseFloat(p.monto)), fecha: typeof p.fecha === "string" ? p.fecha.slice(0, 10) : null, nota: p.nota || p.descripcion || null }))
        .sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""));
    const num = (v) => (Number.isFinite(parseFloat(v)) ? r2(parseFloat(v)) : null);
    return {
        cliente, nombre: simple.nombre, estado: simple.estado || "planificacion",
        fecha: typeof simple.fecha_creacion === "string" ? simple.fecha_creacion.slice(0, 10) : null,
        inicio: typeof simple.fecha_inicio === "string" ? simple.fecha_inicio.slice(0, 10) : null,
        presupuesto: { items: nItems, total_bs: r2(total), capitulos: capitulos.slice(0, 15),
            ...(versiones && trabajo.version ? { version: Versiones.etiqueta(trabajo.version) } : {}) },
        monto_cierre_bs: num(simple.monto_cierre), gasto_total_bs: num(simple.gasto_total),
        cobrado_bs: r2(listaPagos.reduce((a, p) => a + p.monto, 0)), ultimos_pagos: listaPagos.slice(0, 3),
        cronograma: { tareas: tareas.length, avance_promedio: avance, atrasadas, proximas },
    };
}

// Requerimientos que cargó el dueño y todavía no tienen proyecto.
async function requerimientosPendientes() {
    const todos = (await leerRest("requerimientos", false).catch(() => null)) || {};
    const res = Object.keys(todos).filter((k) => todos[k] && typeof todos[k] === "object" && (todos[k].estado || "pendiente") === "pendiente")
        .sort((a, b) => (todos[b].actualizado || 0) - (todos[a].actualizado || 0)).slice(0, 20)
        .map((k) => {
            const r = todos[k];
            return {
                id: k,
                espacio: r.espacio || "rubik",
                titulo: r.titulo || null,
                cliente: (r.cliente && (r.cliente.nombre || r.cliente.empresa)) || null,
                descripcion: String(r.descripcion || "").slice(0, 300) || null,
                actualizado: r.actualizado ? new Date(r.actualizado).toISOString().slice(0, 10) : null,
            };
        });
    return { total: res.length, requerimientos: res };
}

// ── Compras: el mismo módulo que /api/compras (functions/compras/api.js, docs/sesiones/07-compras.md) ──
// Kay dice quién la registra (registrado_por: {rol, nombre, telefono}); la operación es idempotente por `idempotencia`
// (usar el id del mensaje de WhatsApp): reintentar no duplica.
async function compras(accion, params) {
    const C = require("./compras/api");
    const { almacenCompras } = require("./compras");
    const { registrado_por, ...resto } = params || {};
    const rp = registrado_por && typeof registrado_por === "object" ? registrado_por : {};
    const quien = { rol: rp.rol || "dueño", nombre: rp.nombre || null, telefono: rp.telefono || null, via: "whatsapp" };
    const r = await C.atender(almacenCompras(), { ...resto, accion }, quien);
    console.log(`[kayApi] compras ${accion}: ${r.status}`);
    return r.status === 200 ? { error: false, ...r.cuerpo } : { error: true, texto: (r.cuerpo && r.cuerpo.error) || `Error ${r.status}` };
}

// ── Cobros y facturas de venta: el mismo módulo que /api/cobros (functions/cobros/api.js) ──
async function cobros(accion, params) {
    const K = require("./cobros/api");
    const { almacenCobros } = require("./cobros");
    const { registrado_por, ...resto } = params || {};
    const rp = registrado_por && typeof registrado_por === "object" ? registrado_por : {};
    const quien = { rol: rp.rol || "dueño", nombre: rp.nombre || null, telefono: rp.telefono || null, via: "whatsapp" };
    const r = await K.atender(almacenCobros(), { ...resto, accion }, quien, "whatsapp");
    console.log(`[kayApi] cobros ${accion}: ${r.status}`);
    return r.status === 200 ? { error: false, ...r.cuerpo } : { error: true, texto: (r.cuerpo && r.cuerpo.error) || `Error ${r.status}` };
}

// ── Rendiciones de cuentas (caja chica): el mismo módulo que /api/rendiciones (functions/rendiciones/api.js) ──
// registrado_por.rol: "dueño" (lo que carga Renzo queda aprobado) o el rol de quien escribe (trabajador: queda pendiente).
async function rendiciones(accion, params) {
    const { almacenRendiciones, atender } = require("./rendiciones");   // rendición + liquidación (functions/rendiciones/liquidacion.js)
    const K = { atender };
    const { registrado_por, ...resto } = params || {};
    const rp = registrado_por && typeof registrado_por === "object" ? registrado_por : {};
    const quien = { rol: rp.rol || "trabajador", nombre: rp.nombre || null, telefono: rp.telefono || null, via: "whatsapp" };
    const r = await K.atender(almacenRendiciones(), { ...resto, accion }, quien, "whatsapp");
    console.log(`[kayApi] rendiciones ${accion}: ${r.status}`);
    return r.status === 200 ? { error: false, ...r.cuerpo } : { error: true, texto: (r.cuerpo && r.cuerpo.error) || `Error ${r.status}` };
}

// ── Avisos de Rubik para el dueño por WhatsApp (functions/avisos) ──
// ── Envíos de Kay pedidos por el conector (functions/envios): el archivo, el resultado y el registro ──
async function envios(accion, params) {
    const admin = require("firebase-admin");
    const ENV = require("./envios");
    const { crearAlmacen } = require("./agente/almacen");
    const al = crearAlmacen(admin, ENV.RUTAS);
    try {
        if (accion === "archivo") return Object.assign({ error: false }, await ENV.archivoDe(al, params || {}, ENV.depsReales(admin)));
        if (accion === "resultado") return Object.assign({ error: false }, await ENV.resultado(al, params || {}));
        return Object.assign({ error: false }, await ENV.registro(al, params || {}));
    } catch (e) {
        if (e && e.status) return { error: true, texto: e.message };
        throw e;
    }
}

// ── Bandeja de comprobantes de WhatsApp (functions/recuperar/bandeja.js) ──
function depsBandeja(quien) {
    const { lectorClaude, proponerClaude } = require("./recuperar/lector");
    return { leer: lectorClaude(ANTHROPIC_API_KEY.value()), proponer: proponerClaude(ANTHROPIC_API_KEY.value()), modulos: require("./recuperar").modulosPara(quien) };
}
const QUIEN_BANDEJA = { uid: null, rol: "dueño", nombre: "Kay (WhatsApp)", via: "whatsapp" };
async function bandeja(accion, params) {
    const admin = require("firebase-admin");
    const { crearAlmacen } = require("./agente/almacen");
    const Rec = require("./recuperar/api");
    const B = require("./recuperar/bandeja");
    const al = crearAlmacen(admin, B.RUTAS, Rec.ARCHIVOS);
    try {
        if (accion === "guardar") return Object.assign({ error: false }, await B.guardar(al, params || {}, QUIEN_BANDEJA, depsBandeja(QUIEN_BANDEJA)));
        return Object.assign({ error: false }, await B.barrer(al, QUIEN_BANDEJA, depsBandeja(QUIEN_BANDEJA), { forzar: params && params.forzar === true }));
    } catch (e) {
        if (e.status) return { error: true, texto: e.message };
        console.error("[kayApi] bandeja", accion, e);
        return { error: true, texto: "No se pudo usar la bandeja de comprobantes." };
    }
}

async function marcarBandeja(ref, uso) {
    const admin = require("firebase-admin");
    const { crearAlmacen } = require("./agente/almacen");
    const B = require("./recuperar/bandeja");
    return B.marcarPorRef(crearAlmacen(admin, B.RUTAS, []), ref, JSON.parse(JSON.stringify(uso)));
}

async function avisos(accion, params) {
    const A = require("./avisos");
    const admin = require("firebase-admin");
    const { crearAlmacen } = require("./agente/almacen");
    try {
        const r = await A[accion](crearAlmacen(admin, A.RUTAS, []), params || {});
        console.log(`[kayApi] avisos ${accion} ok`);
        return Object.assign({ error: false }, r);
    } catch (e) {
        if (e.status) return { error: true, texto: e.message };
        console.error("[kayApi] avisos", e);
        return { error: true, texto: "No se pudieron leer los avisos." };
    }
}

const ACCIONES = {
    listar_proyectos_activos: {
        soloLectura: true,
        descripcion: "Proyectos que no están entregados ni cancelados, de todos los clientes.",
        ejecutar: listarProyectosActivos,
    },
    buscar_proyecto: {
        soloLectura: true,
        descripcion: "Proyectos (de cualquier estado) cuyo nombre o cliente contiene { texto }.",
        ejecutar: buscarProyecto,
    },
    detalle_proyecto: {
        soloLectura: true,
        descripcion: "Estado, presupuesto, cobros y avance del cronograma de un proyecto { cid, pid }.",
        ejecutar: detalleProyecto,
    },
    herramientas_conector: {
        soloLectura: true,
        descripcion: "Definiciones de las herramientas de lectura del conector de Claude (las mismas que usa Claude).",
        ejecutar: herramientasConector,
    },
    usar_conector: {
        soloLectura: true,
        descripcion: "Corre una herramienta de lectura del conector { nombre, args } con el usuario hub del dueño.",
        ejecutar: usarConector,
    },
    requerimiento: {
        soloLectura: false,
        descripcion: "Crea, edita o adjunta (pdf/imagen) un requerimiento, con la API de la app { accion, ... }. "
            + "crear { cliente?: {cid} | {nombre}, descripcion, espacio?: rubik|sociedad (SOCIEDAD Rubik × Strativa si lo manda Leonardo o Sergio o es un cliente de la sociedad; sin darlo, el de su cliente), origen?: {canal: whatsapp|plataforma|gmail, ref (id del mensaje o del correo), remitente?, asunto?} } → { id, repetido? } "
            + "(con origen.ref, el mismo mensaje/correo no crea otro: devuelve el que ya está). "
            + "adjuntar { id, tipo: pdf|imagen, nombre, datos (base64), ref? (id del archivo: media de WhatsApp o adjunto de Gmail; no se sube dos veces) }.",
        ejecutar: requerimiento,
    },
    cotizar_requerimiento: {
        soloLectura: false,
        descripcion: "Manda un requerimiento a cotizar al Agente IA { id, cid?, pid?, cliente_nombre?, proyecto_nombre?, nota? }.",
        ejecutar: cotizarRequerimiento,
    },
    estado_cotizacion: {
        soloLectura: true,
        descripcion: "Estado del turno del Agente IA { cid, pid, conv } y, si terminó, el borrador.",
        ejecutar: estadoCotizacion,
    },
    mensaje_agente: {
        soloLectura: false,
        descripcion: "Le manda un mensaje del dueño al Agente IA en esa cotización { cid, pid, conv, texto }.",
        ejecutar: mensajeAgente,
    },
    registrar_compra: {
        soloLectura: false,
        descripcion: "Registra una compra (gasto del proyecto, egreso, crédito fiscal si es factura, proveedor y precios) "
            + "{ idempotencia, total?, fecha?, cid?, pid?, proveedor?: {nombre, nit?, contacto?}, factura?: {nit, razon_social?, nro, cuf?, fecha?, monto?}, "
            + "items?: [{material, cantidad, unidad?, precio}], nota?, foto?: {datos_base64, mime?}, pagado_con?: {medio, persona?}, "
            + "categoria?: alquiler|mantenimiento|herramientas|servicios|insumos|equipamiento|otros (gasto de FUNCIONAMIENTO del taller: sin cid/pid; ej. el alquiler, la luz, una herramienta; insumos = material para bodega o que sirve a varios proyectos; equipamiento = máquinas, muebles y mejoras del taller), "
            + "registrado_por: {rol, nombre, telefono} } → { id, repetida, proveedor_id, resumen }",
        ejecutar: (p) => compras("registrar", p),
    },
    registrar_compras: {
        soloLectura: false,
        descripcion: "Varias compras en un pedido (cuando el dueño manda muchas fotos de facturas juntas): "
            + "{ cid?, pid?, categoria? (valen para todas), compras: [ hasta 10 × { idempotencia (el id del mensaje de ESA foto), total, fecha?, "
            + "proveedor?, factura?, items?, nota?, foto: {datos_base64} (la foto de ESA factura), pagado_con? } ], registrado_por } "
            + "→ { registradas, repetidas, con_error, resultados: [{n, ok, id?, error?}] }. Cada una se registra por separado: si una falla "
            + "(o la factura ya estaba cargada: 409, no se duplica), las otras siguen. Leé cada foto por separado y nunca mezcles datos entre fotos.",
        ejecutar: (p) => compras("registrar_lote", p),
    },
    actualizar_precios_base: {
        soloLectura: false,
        descripcion: "Actualiza precios de MATERIALES de la base de Rubik con precios REALES (una compra, una factura o una cotización de proveedor) y LIMPIA la base: "
            + "unifica los repetidos o inventados en el material real. PEDÍ EL SÍ DEL DUEÑO ANTES, mostrándole antes → después y qué se unifica. "
            + "Antes: buscar_base (usar_conector) para la clave y similares_base para los parecidos. "
            + "{ precios: [{clave (la de buscar_base, tiene que existir), precio, unidad?, nombre? (nombre limpio), reemplaza?: [claves de los repetidos que el dueño confirmó]} "
            + "| {nuevo: true, material, unidad, precio, reemplaza?} (solo si no está en la base)], proveedor?: {nombre, nit?} (tiene que estar en Proveedores), "
            + "fuente?: \"compra WhatsApp\", fecha?: AAAA-MM-DD, registrado_por } → { actualizados, unificados, cambios: [{clave, material, antes, despues, variacion_pct, nuevo, unificados?}] }. "
            + "Los reemplazados se borran con copia completa en el historial; el real hereda lo que solo tenían ellos y se reapuntan equivalencias y precios por proveedor.",
        ejecutar: (p) => compras("actualizar_precios", p),
    },
    dar_de_baja_base: {
        soloLectura: false,
        descripcion: "Da de BAJA materiales o mano de obra de la base que NO tienen reemplazo real (inventados o que ya no existen). Para repetidos del mismo "
            + "producto usá actualizar_precios_base con reemplaza (unifica). PEDÍ EL SÍ DEL DUEÑO ANTES, mostrándole qué se borra (clave, nombre, precio). "
            + "{ nodo?: materiales | mano_obra, claves: [claves de buscar_base], motivo, registrado_por } → { dados_de_baja }. Cada uno queda completo en el historial "
            + "(recuperable), con sus equivalencias y precios por proveedor. Solo el dueño.",
        ejecutar: (p) => compras("dar_de_baja", p),
    },
    similares_base: {
        soloLectura: true,
        descripcion: "Materiales PARECIDOS en la base (mismo producto con otro nombre, repetidos que inventaba la IA de antes) para limpiarla "
            + "{ material: \"cinta led blanca 12v rollo 5m\" | clave, limite? } → { parecidos: [{clave, n, u, p, fecha_mod, origen, sim}] }. "
            + "Los números (medidas, voltios, amperes) tienen que coincidir. Son candidatos: mostrale al dueño cuáles son el mismo producto antes de unificar.",
        ejecutar: (p) => compras("similares_base", p),
    },
    anular_compra: {
        soloLectura: false,
        descripcion: "Anula una compra (no se borra; resta del gasto del proyecto y marca la factura) { id, motivo, registrado_por }.",
        ejecutar: (p) => compras("anular", p),
    },
    compra_adjuntar_comprobante: {
        soloLectura: false,
        descripcion: "Pega la foto del comprobante que faltaba a una compra ya registrada { id (compra_id, de rubik_rendicion_proyecto), foto: {datos_base64}, reemplazar?, registrado_por }. "
            + "Queda en la compra, en el gasto del proyecto y en el crédito fiscal. Si ya tiene foto no la pisa (reemplazar: true para cambiarla).",
        ejecutar: (p) => compras("adjuntar_comprobante", p),
    },
    gastos_funcionamiento: {
        soloLectura: true,
        descripcion: "Gastos de funcionamiento del taller (alquiler, mantenimiento, herramientas, servicios) de un mes { mes?: \"AAAA-MM\", meses?: 6 } "
            + "→ { total, por_categoria, gastos: [{fecha, categoria, total, proveedor, nota, comprobante}], historial: [{mes, total, por_categoria}] }.",
        ejecutar: (p) => compras("funcionamiento", p),
    },
    balance_mensual: {
        soloLectura: true,
        descripcion: "Ingresos, egresos (compras, contratistas, cancheos), resultado e IVA de compras de un mes { mes: \"AAAA-MM\" }.",
        ejecutar: (p) => compras("balance_mensual", p),
    },
    cobros_pendientes: {
        soloLectura: true,
        descripcion: "Lo que le falta pagar a un cliente { cid, monto? } → { proyectos: [{pid, proyecto, venta, cobrado, saldo}], facturas_pendientes, saldo_total, "
            + "reparto_sugerido? (con monto: lo más viejo primero), sin_asignar? }. Usalo ANTES de registrar_cobro para proponerle el reparto al dueño.",
        ejecutar: (p) => cobros("pendientes", p),
    },
    listar_cobros: {
        soloLectura: true,
        descripcion: "Cobros y facturas de venta { cid?, pid?, desde?, hasta? (AAAA-MM-DD) } → { cobros, facturas, total_cobrado }.",
        ejecutar: (p) => cobros("listar", p),
    },
    registrar_cobro: {
        soloLectura: false,
        descripcion: "Registra plata que pagó un cliente, repartida entre sus proyectos (y sus facturas) "
            + "{ idempotencia, cid, monto, fecha?, concepto?, medio?: transferencia|qr|efectivo|cheque|deposito|otro, "
            + "aplicaciones: [{pid, monto, factura_id?}] (tienen que sumar el monto), foto?: {datos_base64} (comprobante), registrado_por } "
            + "→ { id, aplicaciones }. Con el sí del dueño al reparto.",
        ejecutar: (p) => cobros("registrar_cobro", p),
    },
    anular_cobro: {
        soloLectura: false,
        descripcion: "Anula un cobro (no se borra; lo quita de cada proyecto y de sus facturas) { idempotencia, id, motivo, registrado_por }.",
        ejecutar: (p) => cobros("anular_cobro", p),
    },
    registrar_factura_venta: {
        soloLectura: false,
        descripcion: "Registra una factura de venta emitida, unida a su proyecto (Impuestos la cuenta) "
            + "{ idempotencia, cid, pid, monto, nro_factura, fecha?, nit?, cuf?, cliente_rs?, foto?: {datos_base64}, registrado_por } → { id }.",
        ejecutar: (p) => cobros("registrar_factura", p),
    },
    anular_factura_venta: {
        soloLectura: false,
        descripcion: "Anula una factura de venta sin cobros aplicados { idempotencia, id, motivo, registrado_por }.",
        ejecutar: (p) => cobros("anular_factura", p),
    },
    pdf_documento: {
        soloLectura: true,
        descripcion: "PDF de un documento, igual al de la pantalla, para mandarlo por WhatsApp → { nombre, mime: \"application/pdf\", base64, bytes, paginas } (máx. 10 MB). "
            + "{ tipo: licitacion, cid, pid, id, modo?: general|detalle } (propuesta al trabajador) · "
            + "{ tipo: liquidacion, cid, pid, id } (estado del contrato para el trabajador: acordado, anticipos y pagos, saldo, comprobantes) · "
            + "{ tipo: contratista, worker_id | nombre, proyectos?: [{cid, pid}] } (BALANCE COMPLETO del contratista, todos sus trabajos: contratos con extras, pagos, comprobantes y rendiciones → total a pagar; el de Tesorería → Contratistas) · "
            + "{ tipo: rendicion, worker_id | telefono, desde?, hasta?, cid?, pid? } (rendición de cuentas de la caja chica: entregado, gastos con recibos, saldo; con cid/pid solo ese proyecto) · "
            + "{ tipo: cotizacion, cid, pid, modo?: normal|impuestos_por_item } (presupuesto para el cliente) · "
            + "{ tipo: orden, cid, pid, modo?: produccion|impresion|impresion_con_imagen|completa } (órdenes de Producción).",
        ejecutar: async (p) => {
            const D = require("./documentos");
            const admin = require("firebase-admin");
            const { crearAlmacen } = require("./agente/almacen");
            const al = crearAlmacen(admin, D.RUTAS, D.ARCHIVOS);
            try { return Object.assign({ error: false }, await D.generar(al, p || {})); }
            catch (e) {
                if (e.status) return { error: true, texto: e.message };
                console.error("[kayApi] pdf_documento", e);
                return { error: true, texto: "No se pudo generar el PDF." };
            }
        },
    },
    rendicion_estado: {
        soloLectura: true,
        descripcion: "Rendición de cuentas de una persona (plata entregada para gastos / caja chica) { worker_id | telefono, desde?, hasta?, cid?, pid? (solo ese proyecto) } "
            + "→ { nombre, totales: {entregado, gastado_aprobado, pendiente_de_aprobar, saldo_en_mano}, movimientos: [{id, tipo: deposito|gasto, fecha, monto, concepto, proyecto, estado, comprobante}], pendientes }. "
            + "saldo_en_mano negativo = gastó más de lo entregado (se le debe).",
        ejecutar: (p) => rendiciones("estado", p),
    },
    rendiciones_proyecto: {
        soloLectura: true,
        descripcion: "Plata para gastos de un proyecto, por persona { cid, pid } → { proyecto, personas: { wid: {nombre, totales: {entregado, gastado_aprobado, pendiente_de_aprobar, saldo_en_mano}, movimientos, pendientes} } }.",
        ejecutar: (p) => rendiciones("proyecto", p),
    },
    rendiciones_resumen: {
        soloLectura: true,
        descripcion: "Todas las personas con plata entregada o gastos: saldo en mano y gastos por aprobar → { personas: [...], total_en_mano, gastos_por_aprobar }.",
        ejecutar: (p) => rendiciones("resumen", p),
    },
    avisos_pendientes: {
        soloLectura: true,
        descripcion: "Avisos de Rubik para el dueño que todavía no se le mandaron por WhatsApp { limite? } → { avisos: [{id, tipo, texto, datos, creado}], quedan }. "
            + "Tipos: rendicion_por_aprobar (datos: worker_id, nombre, gasto_id, monto, concepto, proyecto, cid, pid, con_recibo, con_factura). "
            + "Mandale el texto al dueño, y con su respuesta usá rendicion_aprobar / rendicion_rechazar (worker_id + id = gasto_id). Después, avisos_confirmar.",
        // Kay pide los avisos cada ~30 min: de paso se barre la bandeja (cada 3 h como mucho) y quedan los avisos de
        // comprobantes que llevan más de 24 h sin movimiento.
        ejecutar: async (p) => { await bandeja("barrer", {}).catch(() => null); return avisos("pendientes", p); },
    },
    bandeja_guardar: {
        soloLectura: false,
        descripcion: "Guarda en la bandeja de comprobantes de Rubik una foto o PDF que el dueño mandó por WhatsApp, APENAS LLEGA (lo hace el código de Kay, "
            + "no el modelo) { ref (id del mensaje de WhatsApp), foto: {datos_base64, mime?}, archivo: {nombre?, fecha? AAAA-MM-DD, hora?, autor?, texto? (lo que escribió con la foto)} } "
            + "→ { sha, lectura (monto, fecha, nro_transaccion, beneficiario…), pegado_en? (si ya había un movimiento con el mismo nro y monto, la pegó ahí), candidatos? }. "
            + "Idempotente por ref. Después, cualquier herramienta que registra plata recibe comprobante_ref: ref en vez de la foto.",
        ejecutar: async (p) => bandeja("guardar", p),
    },
    bandeja_barrer: {
        soloLectura: false,
        descripcion: "Pega los comprobantes de la bandeja que ahora coinciden exacto (nro de transacción o de factura + monto) con un movimiento sin foto y "
            + "avisa los que llevan más de 24 h sin movimiento { forzar? } → { pegados, pendientes, avisados }. Nunca registra compras ni pagos.",
        ejecutar: async (p) => bandeja("barrer", p),
    },
    envio_archivo: {
        soloLectura: true,
        descripcion: "Archivo de un envío pedido por el conector (avisos enviar_whatsapp / enviar_mail) { id: envio_id } → { nombre, mime, bytes, base64 }. "
            + "Sale del bucket privado gs://rubik-bolivia-oficina (lo lee Rubik); nunca de un link externo.",
        ejecutar: (p) => envios("archivo", p),
    },
    envio_resultado: {
        soloLectura: false,
        descripcion: "Resultado de un envío por WhatsApp o mail que pidió el conector { id: envio_id, estado: enviado|fallo, detalle? }. "
            + "Avisos enviar_whatsapp / enviar_mail: Kay manda {datos.mensaje} (y el archivo de envio_archivo si hay) desde su número o su correo a "
            + "{datos.destino}; el usuario YA lo confirmó en la oficina. Después, envio_resultado y avisos_confirmar.",
        ejecutar: (p) => envios("resultado", p),
    },
    envios_registro: {
        soloLectura: true,
        descripcion: "Registro de envíos pedidos por el conector (quién pidió, a quién, qué, cuándo y estado) { limite? }.",
        ejecutar: (p) => envios("registro", p),
    },
    avisos_confirmar: {
        soloLectura: false,
        descripcion: "Marca avisos como ya enviados al dueño { ids: [id] } (no vuelven a salir en avisos_pendientes).",
        ejecutar: async (p) => avisos("confirmar", p),
    },
    avisos_configurar: {
        soloLectura: false,
        descripcion: "Registra la URL (https de Cloud Run / Cloud Functions de Kay) a la que Rubik le EMPUJA los avisos al instante { url } (vacía = dejar de empujar). "
            + "Rubik hace POST {origen: 'rubik', avisos: [...]} con Authorization: Bearer <token de identidad de Google de las Functions de rubik-bolivia, audience = esa URL>.",
        ejecutar: async (p) => avisos("configurar", p),
    },
    rendicion_link: {
        soloLectura: false,
        descripcion: "Crea el link personal para que alguien rinda sus gastos desde el celular sin app (mini app: detalle, cantidad, unidad, precio y foto del recibo; queda por aprobar) "
            + "{ idempotencia, worker_id | telefono, cid?, pid? (link de un proyecto), dias? (30), registrado_por } → { url, vence, nombre, proyecto }. Kay se lo manda a la persona con el sí del dueño.",
        ejecutar: (p) => rendiciones("crear_link", p),
    },
    rendicion_entregar: {
        soloLectura: false,
        descripcion: "Registra plata que el dueño le dio a alguien para COMPRAS (rendición, no mano de obra) { idempotencia, worker_id | telefono, monto, fecha?, concepto?, cid?, pid?, medio?: transferencia|qr|efectivo|otro, nro? (transacción: si ya está, no se repite), foto?, registrado_por } → { id, saldo_en_mano, saldo }. Con el sí del dueño.",
        ejecutar: (p) => rendiciones("entregar", p),
    },
    rendicion_devolver: {
        soloLectura: false,
        descripcion: "Registra lo que la persona DEVOLVIÓ de la plata para compras { idempotencia, worker_id | telefono, monto, fecha?, concepto?, cid?, pid?, medio?, nro?, foto?, registrado_por }. Con el sí del dueño.",
        ejecutar: (p) => rendiciones("devolver", p),
    },
    rendicion_liquidacion: {
        soloLectura: true,
        descripcion: "LIQUIDACIÓN de un trabajador en un proyecto { worker_id | telefono, cid, pid } → mano de obra (contratos, pagos, saldo) + rendición de compras (entregado, rendido, saldo y a favor de quién) → neto_a_pagar y explicación.",
        ejecutar: (p) => rendiciones("liquidacion", p),
    },
    rendicion_pagar_liquidacion: {
        soloLectura: false,
        descripcion: "Paga la liquidación y reparte el pago entre la rendición y la mano de obra { worker_id | telefono, cid, pid, monto, lid?, fecha?, medio?, nro?, foto?, registrado_por }. "
            + "Primero SIN confirmar → vista_previa y firma; mostrásela al dueño y con su sí repetí con confirmar: true, firma e idempotencia.",
        ejecutar: (p) => rendiciones("pagar_liquidacion", p),
    },
    rendicion_gasto: {
        soloLectura: false,
        descripcion: "Registra un gasto rendido con su recibo { idempotencia, worker_id | telefono, monto, concepto, fecha?, cid?, pid?, proveedor?, nro? (de la transacción o comprobante: si ya está, no se repite), item? (id o n del ítem del presupuesto), compra_id? (la compra del proyecto que es este gasto: no se cuenta dos veces), foto?: {datos_base64}, registrado_por: {rol, nombre, telefono} }. "
            + "Si lo manda el trabajador (rol distinto de dueño) queda PENDIENTE hasta que el dueño lo apruebe; si lo carga el dueño, aprobado. Con proyecto, al aprobarse cuenta como gasto del proyecto.",
        ejecutar: (p) => rendiciones("registrar_gasto", p),
    },
    rendicion_adjuntar_comprobante: {
        soloLectura: false,
        descripcion: "Pega la foto del comprobante que faltaba a un movimiento de la rendición { idempotencia, worker_id | telefono, tipo: deposito|devolucion|gasto, id (de rendicion_estado → sin_comprobante), foto: {datos_base64}, reemplazar?, registrado_por }.",
        ejecutar: (p) => rendiciones("adjuntar_comprobante", p),
    },
    rendicion_aprobar: {
        soloLectura: false,
        descripcion: "El dueño aprueba un gasto pendiente { idempotencia, worker_id | telefono, id, registrado_por }.",
        ejecutar: (p) => rendiciones("aprobar", p),
    },
    rendicion_rechazar: {
        soloLectura: false,
        descripcion: "El dueño rechaza un gasto pendiente { idempotencia, worker_id | telefono, id, motivo, registrado_por }.",
        ejecutar: (p) => rendiciones("rechazar", p),
    },
    rendicion_anular: {
        soloLectura: false,
        descripcion: "Anula una entrega, una devolución o un gasto cargado por error (no se borra) { idempotencia, worker_id | telefono, tipo: deposito|devolucion|gasto, id, motivo, registrado_por }.",
        ejecutar: (p) => rendiciones("anular", p),
    },
    balance_proyecto: {
        soloLectura: true,
        descripcion: "Finanzas de un proyecto { cid, pid } con la fórmula única del panel (functions/proyectos/finanzas.js): venta, gasto (compras, caja chica, supervisores, mano de obra contratada y pagada), utilidad esperada y con lo pagado, cobrado y saldo por contratista.",
        ejecutar: async (p) => {
            const P = require("./proyectos");
            const r = await P.atender(P.almacenFinanzas(), { accion: "finanzas", cid: p && p.cid, pid: p && p.pid });
            return r.status === 200 ? { error: false, ...r.cuerpo } : { error: true, texto: r.cuerpo.error };
        },
    },
    buscar_contacto: {
        soloLectura: true,
        descripcion: "Busca un contacto por nombre en personal, proveedores y clientes { nombre } → { encontrados: [{nombre, telefono, origen, detalle}] } (hasta 5, el mejor primero).",
        ejecutar: buscarContacto,
    },
    requerimientos_pendientes: {
        soloLectura: true,
        descripcion: "Requerimientos cargados que todavía no tienen proyecto.",
        ejecutar: requerimientosPendientes,
    },
};

// ── Contactos de la base de Rubik (Kay por WhatsApp: "mandale a José Luis…") ──────────────────────
// Busca por nombre en /personal (trabajadores, supervisores, contratistas), /base_datos/proveedores y
// /clientes. Solo devuelve nombre, teléfono y de dónde sale: nada de sueldos ni datos internos.
const sinTildes = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9ñ ]+/g, " ").replace(/\s+/g, " ").trim();

async function buscarContacto(params) {
    const buscado = sinTildes(params.nombre).slice(0, 80);
    if (!buscado) throw new Error("Falta el nombre");
    const admin = require("firebase-admin");
    const db = admin.database();
    const [personal, proveedores, clientes] = await Promise.all(
        ["personal", "base_datos/proveedores", "clientes"].map((r) => db.ref(r).get().then((s) => s.val() || {}).catch(() => ({}))));
    const lista = [];
    const sumar = (obj, origen, arma) => Object.keys(obj).forEach((k) => {
        const v = obj[k];
        if (v && typeof v === "object") { const c = arma(v, k); if (c.nombre && c.telefono) lista.push(Object.assign({ origen }, c)); }
    });
    sumar(personal, "personal", (v, k) => ({ nombre: v.nombre || k.replace(/_/g, " "), telefono: String(v.telefono || v.whatsapp || v.phone || "").trim(), detalle: [v.tipo, v.especialidad].filter(Boolean).join(" · ") || null }));
    sumar(proveedores, "proveedor", (v) => ({ nombre: v.nombre || v.razon_social || "", telefono: String(v.telefono || v.contacto || "").replace(/^S\/N$/i, "").trim(), detalle: v.categoria || null }));
    sumar(clientes, "cliente", (v, k) => ({ nombre: [v.nombre, v.empresa].filter(Boolean).join(" · ") || k, telefono: String(v.wsp || v.whatsapp || v.telefono || "").trim(), detalle: null }));
    const palabras = buscado.split(" ");
    const encontrados = lista
        .map((c) => {
            const n = sinTildes(c.nombre);
            const exacto = n === buscado;
            const todas = palabras.every((p) => new RegExp(`\\b${p}\\b`).test(n));
            const algunas = palabras.filter((p) => p.length > 2 && new RegExp(`\\b${p}\\b`).test(n)).length;
            return { c, puntos: exacto ? 1000 : todas ? 100 + palabras.length : algunas };
        })
        .filter((x) => x.puntos > 0)
        .sort((a, b) => b.puntos - a.puntos)
        .slice(0, 5)
        .map((x) => x.c);
    console.log(`[kayApi] buscar_contacto: ${lista.length} contactos, ${encontrados.length} coincidencias`);
    return { encontrados };
}

// ── Endpoint ──────────────────────────────────────────────────────────────────
// POST { accion, params } → 200 { ok: true, accion, resultado } | { ok: false, error }
exports.kayApi = onRequest({
    region: "us-central1",
    invoker: [KAY_SA],
    timeoutSeconds: 120,   // pdf_documento baja y achica las fotos del ítem
    memory: "1GiB",
    secrets: [ANTHROPIC_API_KEY],   // bandeja de comprobantes: lectura de cada foto
    cors: false,
}, async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Método no permitido" });
    if (!(await verificarKay(req))) return res.status(401).json({ ok: false, error: "No autorizado" });

    const { accion, params } = req.body || {};
    const def = Object.prototype.hasOwnProperty.call(ACCIONES, accion) ? ACCIONES[accion] : null;
    if (!def) return res.status(400).json({ ok: false, error: `Acción desconocida: ${accion}` });

    try {
        const p = params && typeof params === "object" ? Object.assign({}, params) : {};
        // bandeja_ref: Kay pegó una foto de la bandeja por su cuenta (compra, rendición, cobro…) → queda usada en la bandeja
        const bandejaRef = !def.soloLectura && accion !== "bandeja_guardar" && typeof p.bandeja_ref === "string" ? p.bandeja_ref : null;
        delete p.bandeja_ref;
        const resultado = await def.ejecutar(p);
        if (bandejaRef && resultado && !resultado.error) await marcarBandeja(bandejaRef, { via: accion, id: resultado.id || null });
        console.log(`[kayApi] ${accion} ok`);
        return res.status(200).json({ ok: true, accion, resultado });
    } catch (e) {
        console.error(`[kayApi] ${accion} falló:`, e.message);
        return res.status(500).json({ ok: false, error: "Error interno ejecutando la acción" });
    }
});
