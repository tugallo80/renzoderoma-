/**
 * Herramientas del conector MCP "Rubik" (etapa 1). Ver docs/sesiones/05-rubik-agente-app.md.
 *
 * - Las de cotizar son LAS MISMAS del Agente IA de la app (functions/agente/herramientas.js): misma validación de origen,
 *   recetas, rutas A/B, alternativas, "por confirmar", características, normas y memoria. Acá solo se les agrega
 *   cid/pid/conv (en la app los pone el chat) y se corren con el mismo contexto.
 * - La cotización termina en el MISMO borrador del agente: /proyectos/{cid}/{pid}/agente/conversaciones/{conv}/borrador
 *   (una conversación por chat de Claude). El dueño lo ve y lo aplica desde la app, o con aplicar_al_presupuesto.
 * - Cada herramienta valida su entrada y corre con un almacén ACOTADO a los nodos que le tocan (almacen.acotar).
 * - Lo que el dueño dice en el chat de Claude vale como origen "dueño:<id>" solo si se registró con
 *   registrar_mensaje_del_dueno (queda en la conversación de la app, como si lo hubiera escrito ahí).
 */
const ESP = require("../sociedad/espacio");   // espacio: "rubik" | "sociedad" (Sociedad Rubik × Strativa)
const AG = require("../agente/herramientas");
const B = require("../agente/compartido/agente-borrador.js");
const N = require("../agente/compartido/agente-nucleo.js");
const R = require("../agente/rutas");
const API = require("../agente/api");
const { acotar } = require("../agente/almacen");
const IMG = require("./imagen");
const V = require("../agente/compartido/versiones.js");   // versiones del presupuesto (public/js/versiones.js)
const VER = require("../proyectos/versiones");            // operaciones de versiones del servidor (con respaldo)
const ORD = require("../proyectos/ordenar");              // ordenar el presupuesto (botón "Mover" de la app), reubicando licitaciones y cronograma
const { subclienteDe, limpiarSubcliente } = require("../proyectos/subcliente");   // marca dentro del cliente (STRATIVA → PEPSI, CBN…)

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const lista = (x) => (Array.isArray(x) ? x : Object.keys(x || {}).sort((a, b) => Number(a) - Number(b)).map((k) => x[k])).filter(Boolean);

class ErrorHerramienta extends Error {}
const falla = (m) => { throw new ErrorHerramienta(m); };

// ---------------------------------------------------------------- nodos que puede tocar cada grupo de herramientas
const RUTAS = {
    clientes: () => [/^clientes(\/|$)/],
    proyectos: (cid) => [new RegExp(`^proyectos/${esc(cid)}(/[^/]+)?(/(nombre|estado|fecha_creacion|tipo|orden))?$`), new RegExp(`^clientes/${esc(cid)}$`)],
    presupuesto: (cid, pid) => [new RegExp(`^proyectos/${esc(cid)}/${esc(pid)}(/(nombre|estado|presupuesto)(/.*)?)?$`)],
    // lo mismo que el agente de la app, pero solo de ESTE proyecto
    agente: (cid, pid) => [
        new RegExp(`^proyectos/${esc(cid)}/${esc(pid)}/agente(/|$)`),
        new RegExp(`^proyectos/${esc(cid)}/${esc(pid)}/presupuesto(/|$)`),
        /^base_datos(\/|$)/, /^agente_memoria(\/|$)/, /^config\/agente$/,
    ],
    aplicar: (cid, pid) => [
        new RegExp(`^proyectos/${esc(cid)}/${esc(pid)}/(agente|presupuesto)(/|$)`),
        /^respaldos_agente\/\d{4}-\d{2}-\d{2}(\/|$)/,
    ],
    base: () => [/^base_datos(\/|$)/],
    memoria: () => [/^agente_memoria(\/|$)/, /^base_datos(\/|$)/],
};

// ---------------------------------------------------------------- esquemas comunes
const P_CID = { type: "string", description: "Id del cliente (de listar_clientes)." };
const P_PID = { type: "string", description: "Id del proyecto (de listar_proyectos)." };
const P_CONV = { type: "string", description: "Id de la conversación de esta cotización (lo da abrir_cotizacion). Usá siempre el mismo en todo el chat." };

function conProyecto(schema, conConv) {
    const s = JSON.parse(JSON.stringify(schema || { type: "object", properties: {} }));
    s.properties = Object.assign({ cid: P_CID, pid: P_PID }, conConv ? { conv: P_CONV } : {}, s.properties || {});
    s.required = ["cid", "pid"].concat(conConv ? ["conv"] : [], s.required || []);
    return s;
}

/**
 * ¿Existe la conversación? Las nuevas tienen conversaciones_meta; la "principal" (la primera del chat de la app, donde viven
 * las cotizaciones viejas) existe si tiene meta, borrador o mensajes.
 */
async function existeConv(almacen, cid, pid, conv) {
    const raiz = R.RAIZ(cid, pid);
    if (await almacen.leer(`${raiz}/conversaciones_meta/${conv}`)) return true;
    if (conv !== R.PRINCIPAL) return false;
    return (await almacen.leer(`${raiz}/borrador/version`)) != null || (await almacen.leer(`${raiz}/conversacion/mensajes`)) != null;
}

const BLOQUEO_MS = 10 * 60 * 1000;
/** Si el Agente IA de la app está trabajando en ESA conversación, no se escribe desde Claude (se pisarían). */
async function agenteLibre(almacen, cid, pid, conv) {
    const est = await almacen.leer(`${R.RAIZ(cid, pid)}/estado`);
    if (est && (est.fase === "trabajando" || est.fase === "en_cola") && almacen.ahora() - (est.actualizado || 0) < BLOQUEO_MS && (est.conv || R.PRINCIPAL) === conv) {
        falla("el Agente IA de la app está trabajando en esta conversación ahora mismo: esperá a que termine y volvé a intentar");
    }
}

/** Revisa cid/pid/conv y que el proyecto exista; si la herramienta escribe, que el agente de la app no esté en esa conversación. */
async function proyecto(almacen, e, conConv, escribe) {
    if (!ID.test(String(e.cid || "")) || !ID.test(String(e.pid || ""))) falla("cid/pid inválidos");
    if (conConv && (!e.conv || !ID.test(String(e.conv)))) falla("conv inválida: abrí la cotización con abrir_cotizacion y usá su id");
    const al = acotar(almacen, RUTAS.presupuesto(e.cid, e.pid));
    const p = (await al.leer(`proyectos/${e.cid}/${e.pid}/nombre`)) || ((await al.leer(`proyectos/${e.cid}/${e.pid}/estado`)) != null ? "(sin nombre)" : null);
    if (p == null) falla(`no existe el proyecto ${e.pid} del cliente ${e.cid}`);
    if (conConv) {
        const alA = acotar(almacen, RUTAS.agente(e.cid, e.pid));
        if (!(await existeConv(alA, e.cid, e.pid, e.conv))) falla(`no existe la conversación ${e.conv} en este proyecto: mirá listar_cotizaciones o abrí una con abrir_cotizacion`);
        if (escribe !== false) await agenteLibre(alA, e.cid, e.pid, e.conv);
    }
    return p;
}

/** Ítems del presupuesto que aplicó cada conversación del agente: { conv: [{n, id, desc, activo}] }. */
function itemsPorConv(items) {
    const r = {};
    lista(items).forEach((x, n) => {
        if (!x || x.type === "chapter" || x.origen !== "agente") return;
        const c = (x.agente && x.agente.conv) || R.PRINCIPAL;
        (r[c] = r[c] || []).push({ n, id: x.id || undefined, desc: x.desc, activo: x.activo !== false, condicion: (x.agente && x.agente.condicion) || undefined });
    });
    return r;
}

/** Para que el Agente IA de la app se entere en su próximo turno de lo que se cambió desde Claude (como las ediciones a mano). */
async function anotarParaLaApp(al, cid, pid, conv, texto) {
    await al.agregar(`${R.raizConv(cid, pid, conv)}/conversacion/ediciones`, { texto: `Desde Claude: ${texto}`.slice(0, 600), fecha: al.ahora() });
}

/** Corre una herramienta del agente de la app con el contexto de este proyecto y conversación. */
async function correrDelAgente(nombre, almacen, uid, e, entrada) {
    const h = AG.HERRAMIENTAS.find((x) => x.def.name === nombre);
    const ctx = { almacen: acotar(almacen, RUTAS.agente(e.cid || "-", e.pid || "-")), cid: e.cid, pid: e.pid, conv: e.conv, uid, mensajesAgente: [] };
    return h.correr(ctx, entrada);
}

const sinProyecto = (e) => { const x = Object.assign({}, e); delete x.cid; delete x.pid; delete x.conv; return x; };
const defAgente = (nombre) => AG.HERRAMIENTAS.find((x) => x.def.name === nombre).def;

const NOTA_ORIGEN = "\nEn este chat (Claude, fuera de la app): lo que dice el dueño se cita como dueño:<id> con el id que devuelve registrar_mensaje_del_dueno; una cota leída de un PDF o una foto adjuntos al chat, como cota_plano:<id> p.<n> \"<cita>\" con el id de registrar_lectura_de_archivo.";

// ---------------------------------------------------------------- resúmenes
function totalItems(items) {
    let total = 0, n = 0, apagados = 0;
    lista(items).forEach((x) => {
        if (x.type === "chapter") return;
        n++;
        if (x.activo === false) { apagados++; return; }
        total += (parseFloat(x.pu) || 0) * (parseFloat(x.cant) || 0);
    });
    return { items: n, total: r2(total), fuera_del_total: apagados || undefined };
}

/** Versiones del presupuesto (solo si el proyecto ya las usa): nombre, estado y total de cada una. */
function resumenVersiones(pres) {
    if (!pres || !pres.versiones) return undefined;
    const r = V.resumen(pres);
    return r.versiones.map((v) => ({ version_id: v.id, nombre: v.nombre, estado: v.estado, total: r2(v.total), de_trabajo: v.de_trabajo }));
}
/** Las filas de la versión de trabajo (aprobada; si no, la activa), con su posición original n. */
function itemsDeTrabajo(pres) {
    const items = V.comoLista((pres || {}).items);
    if (!pres || !pres.versiones) return items.filter(Boolean);
    return V.enTrabajo(pres).filas.map((f) => f.item);
}
/**
 * Paso 2 de una propuesta (apagar/prender/eliminar ítems): valida la confirmación del dueño (mensaje suyo registrado
 * DESPUÉS de la propuesta, no copiado, que no confirmó otra), que no venció, y la toma (estado "aplicando", un solo uso).
 */
async function tomarPropuesta(almacen, al, e, tipos, otraHerramienta) {
    if (!ID.test(String(e.propuesta || ""))) falla("propuesta inválida");
    const RC = R.raizConv(e.cid, e.pid, e.conv);
    const rutaP = `proyectos/${e.cid}/${e.pid}/agente/propuestas/${e.propuesta}`;
    const prop = await al.leer(rutaP);
    if (!prop) falla(`no existe la propuesta ${e.propuesta}`);
    if (!tipos.includes(prop.tipo)) falla(`esa propuesta es de otro tipo (${prop.tipo}): confirmala con ${otraHerramienta}`);
    if (e.version_id && prop.version_id && String(e.version_id) !== prop.version_id) falla(`esa propuesta es de la versión ${prop.version_id}, no de ${e.version_id}`);
    if (prop.estado !== "pendiente") falla(`la propuesta ya está ${prop.estado}`);
    const ahora = almacen.ahora();
    if (prop.vence < ahora) { await al.actualizar(rutaP, { estado: "vencida" }); falla("la propuesta venció (24 h): volvé a proponer"); }
    const o = N.parsearOrigen(e.confirmacion);
    const ref = o && o.tipo === "dueño" ? String(o.ref).split(/\s/)[0] : null;
    const msg = ref && ID.test(ref) ? await al.leer(`${RC}/conversacion/mensajes/${ref}`) : null;
    if (!msg || msg.rol !== "dueno") falla("hace falta la confirmación del dueño: registrá su respuesta con registrar_mensaje_del_dueno y pasá dueño:<id>");
    if (!(msg.fecha > prop.creada) || msg.copiado_de) falla("la confirmación tiene que ser un mensaje del dueño posterior a la propuesta (mostrale la lista y esperá su respuesta)");
    // la misma respuesta no confirma dos propuestas, y la propuesta se usa una sola vez
    const usada = await al.transaccion(`proyectos/${e.cid}/${e.pid}/agente/confirmaciones/${ref}`, (cur) => (cur == null ? e.propuesta : cur === e.propuesta ? cur : undefined));
    if (!usada.ok || usada.valor !== e.propuesta) falla("ese mensaje del dueño ya confirmó otra propuesta");
    const tomada = await al.transaccion(rutaP, (cur) => (cur == null ? null : cur.estado === "pendiente" ? Object.assign({}, cur, { estado: "aplicando" }) : undefined));
    if (!tomada.ok || !tomada.valor || tomada.valor.estado !== "aplicando") falla("la propuesta ya se está aplicando o se aplicó");
    return { prop, ref, ahora, rutaP };
}

/** confirmar_propuesta de proponer_ordenar: misma foto de la versión → respaldo → orden nuevo + referencias reubicadas. */
async function confirmarOrden(almacen, al, e, uid, { prop, ref, ahora, rutaP, RC }) {
    const base = `proyectos/${e.cid}/${e.pid}`;
    const alRef = acotar(almacen, RUTAS.aplicar(e.cid, e.pid).concat(ORD.RUTAS_REF));
    const pres = (await al.leer(`${base}/presupuesto`)) || {};
    const items = V.comoLista(pres.items);
    let plan;
    try { plan = ORD.planear(items, prop.version_id, prop.movimientos); } catch (err) { if (!(err instanceof ORD.ErrorOrden)) throw err; plan = null; }
    const foto = plan ? JSON.stringify(plan.slots.map((n) => [n, items[n].id || null, items[n].type === "chapter" ? "§" + (items[n].name || "") : (items[n].desc || "")])) : null;
    if (!plan || foto !== prop.foto) {
        await al.actualizar(rutaP, { estado: "vencida", motivo_vencida: "el presupuesto cambió" });
        falla("el presupuesto cambió desde la propuesta (se agregaron, movieron o renombraron filas): volvé a proponer");
    }
    const refs = await ORD.leerReferencias(alRef, base);
    const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
    const respaldo = await al.agregar(`respaldos_agente/${dia}`, { ruta: `${base}/presupuesto/items`, antes: JSON.stringify(pres.items || null), referencias_antes: JSON.stringify(refs), motivo: `confirmar_propuesta ${e.propuesta} (ordenar)`, fecha: ahora, uid });
    const nuevos = ORD.reordenar(items, plan, prop.version_id, !!pres.versiones);
    const cambiosRef = ORD.cambiosReferencias(base, refs, plan.mapa);
    await alRef.actualizarVarios(Object.assign({ [`${base}/presupuesto/items`]: JSON.parse(JSON.stringify(nuevos)) }, cambiosRef));
    await al.actualizar(rutaP, { estado: "aplicada", aplicada: ahora, confirmacion: `dueño:${ref}`, respaldo: `respaldos_agente/${dia}/${respaldo}` });
    const texto = `Presupuesto ordenado (${prop.motivo}): ${(prop.hechos || []).join("; ")}.`;
    await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: ahora, texto: `↕ ${texto}` });
    await anotarParaLaApp(al, e.cid, e.pid, e.conv, texto);
    return { ok: true, ordenado: prop.hechos, movidas: Object.keys(plan.mapa).length, referencias_reubicadas: Object.keys(cambiosRef).length || undefined,
        respaldo: `respaldos_agente/${dia}/${respaldo}`, orden: ORD.vistaPrevia(ORD.planear(nuevos, prop.version_id, [])),
        aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue antes de editarlo." };
}

/** confirmar_propuesta de proponer_renombrar_capitulo: el capítulo sigue igual → respaldo → nombre nuevo. */
async function confirmarRenombre(almacen, al, e, uid, { prop, ref, ahora, rutaP, RC }) {
    const base = `proyectos/${e.cid}/${e.pid}`;
    const rutaItems = `${base}/presupuesto/items`;
    const crudo = await al.leer(rutaItems);
    const it = V.comoLista(crudo)[prop.n];
    if (!it || it.type !== "chapter" || (it.id || null) !== (prop.id || null) || (it.name || "") !== prop.nombre_antes) {
        await al.actualizar(rutaP, { estado: "vencida", motivo_vencida: "el presupuesto cambió" });
        falla(`el capítulo n ${prop.n} cambió desde la propuesta: volvé a proponer`);
    }
    const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
    const respaldo = await al.agregar(`respaldos_agente/${dia}`, { ruta: rutaItems, antes: JSON.stringify(crudo), motivo: `confirmar_propuesta ${e.propuesta} (renombrar_capitulo)`, fecha: ahora, uid });
    await al.actualizar(`${rutaItems}/${prop.n}`, { name: prop.nombre_nuevo });
    await al.actualizar(rutaP, { estado: "aplicada", aplicada: ahora, confirmacion: `dueño:${ref}`, respaldo: `respaldos_agente/${dia}/${respaldo}` });
    const texto = `Capítulo «${prop.nombre_antes}» renombrado a «${prop.nombre_nuevo}»${prop.motivo ? ` (${prop.motivo})` : ""}.`;
    await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: ahora, texto: `✏️ ${texto}` });
    await anotarParaLaApp(al, e.cid, e.pid, e.conv, texto);
    return { ok: true, n: prop.n, capitulo: prop.nombre_nuevo, antes: prop.nombre_antes, respaldo: `respaldos_agente/${dia}/${respaldo}`,
        aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue antes de editarlo." };
}

/** Corre una operación de versiones del servidor (functions/proyectos/versiones.js): respaldo, historial e idempotencia. */
async function operarVersiones(almacen, uid, b) {
    try { return await VER.operar(acotar(almacen, VER.RUTAS), b, { uid, via: "claude" }); }
    catch (err) { if (err && err.status) falla(err.message); throw err; }
}

function filaApu(f, i) {
    const x = [i + 1, f.d, `${f.q} ${f.u || ""}`.trim(), f.p];
    const o = [f.resta && "resta", f.origen_q && `q ${f.origen_q}`, f.origen_p && `p ${f.origen_p}`].filter(Boolean).join(" · ");
    if (o) x.push(o);
    return x;
}

// ---------------------------------------------------------------- herramientas
const HERRAMIENTAS = [
    // ---------- clientes y proyectos
    {
        def: {
            name: "listar_clientes",
            title: "Listar clientes",
            description: "Lista los clientes (id, nombre, rubro y espacio: \"rubik\" = clientes del taller, \"sociedad\" = clientes de la Sociedad Rubik × Strativa). Filtrá por texto (sin acentos) o por espacio. Para trabajar con un cliente usá su id en listar_proyectos.",
            inputSchema: { type: "object", properties: { texto: { type: "string", description: "Opcional: parte del nombre o del rubro." }, espacio: { type: "string", enum: ESP.ESPACIOS, description: "Opcional: solo los de ese espacio." }, limite: { type: "integer", description: "Por defecto 50, máximo 200." } } },
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            const todos = (await acotar(almacen, RUTAS.clientes()).leer("clientes")) || {};
            const q = norm(e.texto);
            const res = Object.keys(todos).filter((k) => todos[k] && typeof todos[k] === "object")
                .map((k) => ({ cid: k, nombre: todos[k].nombre || "(sin nombre)", rubro: todos[k].rubro || undefined, espacio: ESP.espacioDe(todos[k]), es_socio: todos[k].es_socio === true || undefined }))
                .filter((c) => (!q || norm(`${c.nombre} ${c.rubro || ""}`).includes(q)) && (!e.espacio || c.espacio === e.espacio))
                .sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
            const lim = Math.min(Math.max(parseInt(e.limite || 50, 10) || 50, 1), 200);
            return { encontrados: res.length, clientes: res.slice(0, lim) };
        },
    },
    {
        def: {
            name: "crear_cliente",
            title: "Crear cliente",
            description: "Crea un cliente nuevo en el directorio de Rubik (como en clientes.html). Si ya hay uno con el mismo nombre, NO lo crea y devuelve el existente (para crearlo igual: forzar true, solo si el dueño lo confirma). El logo, la portada y el PIN del portal se cargan después en la app.",
            inputSchema: {
                type: "object",
                properties: {
                    nombre: { type: "string", maxLength: 120 }, rubro: { type: "string", maxLength: 120 },
                    wsp: { type: "string", maxLength: 40, description: "WhatsApp, si el dueño lo dio." }, email: { type: "string", maxLength: 120 },
                    espacio: { type: "string", enum: ESP.ESPACIOS, description: "\"sociedad\" si es un cliente de la Sociedad Rubik × Strativa (lo traen Strativa, Leonardo o Sergio, o la marca es de la sociedad); por defecto \"rubik\". Si no está claro, preguntá «¿Rubik o sociedad?» antes de crear." },
                    forzar: { type: "boolean" },
                },
                required: ["nombre"],
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            const al = acotar(almacen, RUTAS.clientes());
            const nombre = String(e.nombre).trim();
            if (nombre.length < 2) falla("nombre muy corto");
            if (e.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email)) falla("email inválido");
            const todos = (await al.leer("clientes")) || {};
            const igual = Object.keys(todos).find((k) => todos[k] && norm(todos[k].nombre) === norm(nombre));
            if (igual && !e.forzar) return { creado: false, ya_existe: { cid: igual, nombre: todos[igual].nombre }, aviso: "Ya hay un cliente con ese nombre: usá ese cid. Si el dueño confirma que es otro, repetí con forzar: true." };
            const ahora = new Date(almacen.ahora()).toISOString();
            const cid = await al.agregar("clientes", { espacio: ESP.valido(e.espacio) || "rubik", nombre, rubro: String(e.rubro || "").trim(), wsp: String(e.wsp || "").trim(), email: String(e.email || "").trim(), logo: "", cover: "", fecha_creacion: ahora, fecha_mod: ahora, creado_por: e.registrado_por && e.registrado_por.via === "whatsapp" ? "kay" : "claude" });
            return { creado: true, cid, nombre, espacio: ESP.valido(e.espacio) || "rubik" };
        },
    },
    {
        def: {
            name: "listar_proyectos",
            title: "Listar proyectos de un cliente",
            description: "Lista los proyectos de un cliente con su estado (cotizacion, planificacion, produccion, entregado, cerrado), mes, cantidad de ítems y total del presupuesto (sin impuestos ni descuento; los ítems apagados no suman; si hay versiones, el de la versión de trabajo: la aprobada o, si no hay, la activa), sus versiones (nombre, estado y total de cada una) y cuántas cotizaciones del agente tiene.",
            inputSchema: { type: "object", properties: { cid: P_CID, estado: { type: "string", enum: ["cotizacion", "planificacion", "produccion", "entregado", "cerrado"] }, texto: { type: "string" },
                subcliente: { type: "string", description: "Opcional: solo los de ese subcliente (marca dentro del cliente, ej. PEPSI o CBN dentro de STRATIVA)." },
                incluir_archivados: { type: "boolean", description: "Los proyectos archivados por el dueño (viejos) no se listan salvo con true." } }, required: ["cid"] },
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            if (!ID.test(String(e.cid || ""))) falla("cid inválido");
            const al = acotar(almacen, [new RegExp(`^proyectos/${esc(e.cid)}$`), new RegExp(`^clientes/${esc(e.cid)}$`)]);
            const cli = await al.leer(`clientes/${e.cid}`);
            if (!cli) falla(`no existe el cliente ${e.cid}`);
            const ps = (await al.leer(`proyectos/${e.cid}`)) || {};
            const q = norm(e.texto);
            const res = Object.keys(ps).filter((k) => ps[k] && typeof ps[k] === "object").map((k) => {
                const p = ps[k], pres = p.presupuesto || {};
                const ag = p.agente || {};
                return Object.assign({ pid: k, nombre: p.nombre || "(sin nombre)", espacio: ESP.espacioDe(p, cli), estado: typeof p.estado === "string" ? p.estado : "planificacion",
                    mes: String(p.fecha_creacion || "").slice(0, 7) || undefined, subcliente: subclienteDe(p) || undefined, tipo: p.tipo || undefined, archivado: p.archivado === true || undefined },
                totalItems(itemsDeTrabajo(pres)), { versiones: resumenVersiones(pres), cotizaciones_agente: Object.keys(ag.conversaciones_meta || {}).length || undefined });
            }).filter((p) => (e.incluir_archivados === true || !p.archivado) && (!e.estado || p.estado === e.estado) && (!q || norm(p.nombre).includes(q))
                && (!e.subcliente || norm(p.subcliente) === norm(e.subcliente)))
                .sort((a, b) => String(b.mes || "").localeCompare(String(a.mes || "")));
            const subclientes = [...new Set(res.map((p) => p.subcliente).filter(Boolean))].sort();
            return { cliente: cli.nombre, espacio: ESP.espacioDe(cli), subclientes: subclientes.length ? subclientes : undefined, proyectos: res };
        },
    },
    {
        def: {
            name: "crear_proyecto",
            title: "Crear proyecto",
            description: "Crea un proyecto dentro de un cliente (como en proyectos-cliente.html), por defecto en estado \"cotizacion\". Si ya hay uno con el mismo nombre en ese cliente, no lo crea y devuelve el existente (forzar: true para crearlo igual, si el dueño lo confirma). El espacio sale del cliente; con espacio lo podés fijar para este proyecto (ej. un proyecto de la sociedad dentro del cliente STRATIVA). ESPACIO: si el pedido viene de Strativa, Leonardo o Sergio, o la marca es de la Sociedad Rubik × Strativa, va en el espacio \"sociedad\"; si no está claro, preguntá en una línea «¿Rubik o sociedad?» antes de crear. SOCIEDAD: todo proyecto nuevo de la sociedad va en el cliente STRATIVA con subcliente = la marca (PEPSI, CBN…); NUNCA crees un cliente suelto en el espacio sociedad.",
            inputSchema: {
                type: "object",
                properties: {
                    cid: P_CID, nombre: { type: "string", maxLength: 120 },
                    estado: { type: "string", enum: ["cotizacion", "planificacion", "produccion", "entregado", "cerrado"] },
                    mes: { type: "string", description: "Opcional: AAAA-MM del proyecto (por defecto, este mes)." },
                    agencia: { type: "boolean", description: "Formato de cotización de agencia (solo si el dueño lo pide)." },
                    espacio: { type: "string", enum: ESP.ESPACIOS, description: "Opcional: rubik o sociedad. Por defecto, el del cliente." },
                    subcliente: { type: "string", maxLength: 60, description: "Opcional: la marca dentro del cliente (subcarpeta en la app), ej. PEPSI o CBN dentro de STRATIVA. Usá el mismo nombre que ya tengan otros proyectos (mirá subclientes en listar_proyectos)." },
                    forzar: { type: "boolean" },
                },
                required: ["cid", "nombre"],
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            if (!ID.test(String(e.cid || ""))) falla("cid inválido");
            const al = acotar(almacen, RUTAS.proyectos(e.cid));
            const cliP = await al.leer(`clientes/${e.cid}`);
            if (!cliP) falla(`no existe el cliente ${e.cid}`);
            const nombre = String(e.nombre).trim();
            if (nombre.length < 2) falla("nombre muy corto");
            if (e.mes && !/^\d{4}-(0[1-9]|1[0-2])$/.test(e.mes)) falla("mes: AAAA-MM");
            const ps = (await acotar(almacen, [new RegExp(`^proyectos/${esc(e.cid)}$`)]).leer(`proyectos/${e.cid}`)) || {};
            const igual = Object.keys(ps).find((k) => ps[k] && norm(ps[k].nombre) === norm(nombre));
            if (igual && !e.forzar) return { creado: false, ya_existe: { pid: igual, nombre: ps[igual].nombre, estado: ps[igual].estado }, aviso: "Ya hay un proyecto con ese nombre en este cliente: usá ese pid. Si es otro, repetí con forzar: true." };
            const fecha = e.mes ? `${e.mes}-01T00:00:00.000Z` : new Date(almacen.ahora()).toISOString();
            const datos = { nombre, espacio: ESP.espacioDe(e.espacio, cliP), estado: e.estado || "cotizacion", fecha_creacion: fecha, orden: Object.keys(ps).length };
            if (e.agencia) datos.tipo = "agencia";
            const sub = limpiarSubcliente(e.subcliente, ps);
            if (sub) datos.subcliente = sub;
            const pid = await al.agregar(`proyectos/${e.cid}`, datos);
            return { creado: true, cid: e.cid, pid, nombre, espacio: datos.espacio, estado: datos.estado, subcliente: sub || undefined, siguiente: "abrir_cotizacion para empezar a cotizar en este proyecto" };
        },
    },
    {
        def: {
            name: "ver_presupuesto",
            title: "Ver presupuesto",
            description: "Muestra el presupuesto de un proyecto tal como está en la app: capítulos (n, id; \"vacio\": true si no tienen ítems: se pueden borrar con proponer_eliminar_items), ítems (n = posición, id, nombre, cantidad, unidad, PU, total, si está apagado o es del agente) y el total. Si el proyecto tiene versiones, muestra la lista (nombre, estado: borrador/activa/aprobada/archivada, total) y las filas de la versión de trabajo (la aprobada; si no hay, la activa), salvo que pidas otra con \"version\" (su version_id, o \"todas\"). n es siempre la posición real en el presupuesto. Con \"item\" (n o id) trae además el APU de ese ítem (filas mat/mo/eq/sub con su origen) y sus características.",
            inputSchema: { type: "object", properties: { cid: P_CID, pid: P_PID, item: { type: "string", description: "Opcional: n (posición) o id del ítem para ver su APU." },
                version: { type: "string", description: "Opcional: version_id a mostrar, o \"todas\". Por defecto, la versión de trabajo." },
                version_id: { type: "string", description: "Lo mismo que \"version\" (id de la versión a mostrar)." } }, required: ["cid", "pid"] },
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            const nombre = await proyecto(almacen, e, false);
            if (!e.version && e.version_id) e = Object.assign({}, e, { version: e.version_id });
            const al = acotar(almacen, RUTAS.presupuesto(e.cid, e.pid));
            const estado = await al.leer(`proyectos/${e.cid}/${e.pid}/estado`);
            const pres = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
            const items = lista(pres.items);
            const todas = V.comoLista(pres.items);   // con huecos: n = posición real
            let vidVer = null;
            if (pres.versiones && e.version !== "todas") {
                vidVer = e.version ? String(e.version) : V.deTrabajo(pres.versiones, todas);
                if (!V.buscar(pres.versiones, vidVer, todas)) falla(`no existe la versión ${vidVer} (mirá "versiones")`);
            }
            const enVer = (n) => !vidVer || V.filas(todas, vidVer).some((f) => f.n === n);
            const vVer = vidVer ? V.buscar(pres.versiones, vidVer, todas) : null;
            const salida = { proyecto: nombre, estado: typeof estado === "string" ? estado : "planificacion", ...totalItems(vidVer ? V.filas(todas, vidVer).map((f) => f.item) : items),
                version: vVer ? { version_id: vidVer, nombre: vVer.nombre, estado: vVer.estado, suma_al_proyecto: vidVer === V.deTrabajo(pres.versiones, todas) } : undefined,
                versiones: resumenVersiones(pres),
                impuestos: pres.impuestos ? "IVA 13% + IT 3%" : undefined, entrega: (pres.cond && pres.cond.entrega) || undefined, descuento: pres.descuento || pres.descuento_pct ? { bs: pres.descuento || 0, pct: pres.descuento_pct || 0 } : undefined, filas: [] };
            const vacios = ORD.capitulosVacios(todas);
            todas.forEach((x, i) => {
                if (!x || !enVer(i)) return;
                if (x.type === "chapter") { salida.filas.push({ n: i, capitulo: x.name, id: x.id || undefined, vacio: vacios.has(i) || undefined }); return; }
                const f = { n: i, id: x.id || undefined, desc: x.desc, cant: `${x.cant} ${x.und || ""}`.trim(), pu: r2(x.pu), total: r2((parseFloat(x.pu) || 0) * (parseFloat(x.cant) || 0)) };
                if (x.activo === false) f.apagado = true;
                if (f.total < 0) f.credito = true;   // ítem de crédito/descuento: resta al total
                if (x.origen === "agente") f.agente = (x.agente && x.agente.condicion) || true;
                if (pres.versiones && e.version === "todas") f.version_id = x.version_id || undefined;
                salida.filas.push(f);
            });
            if (e.item != null && e.item !== "") {
                const k = todas.findIndex((x, i) => x && (String(i) === String(e.item) || (x.id && x.id === e.item)));
                const it = todas[k];
                if (!it || it.type === "chapter") falla(`no hay un ítem ${e.item}`);
                const apu = it.apu || {};
                salida.detalle = { n: k, desc: it.desc, caracteristicas: it.feat || undefined, recargos: { cs: apu.cs, ind: apu.ind, util: apu.util }, signo: apu.signo === -1 ? "negativo (crédito)" : undefined,
                    mat: lista(apu.mat).map(filaApu), mo: lista(apu.mo).map(filaApu), eq: lista(apu.eq).map(filaApu), sub: lista(apu.sub).map(filaApu) };
            }
            return salida;
        },
    },

    // ---------- cotizar: abrir, registrar lo del chat, borrador
    {
        def: {
            name: "listar_cotizaciones",
            title: "Listar cotizaciones de un proyecto",
            description: "Lista las conversaciones del Agente IA de un proyecto (las de la app y las de Claude): título, fecha, costo de la API (si se hizo en la app), versión y total del borrador, si se aplicó, de qué versión salió y los ítems del presupuesto que aplicó cada una (n, id, nombre, si está apagado). Sirve para encontrar cuál retomar con abrir_cotizacion. \"principal\" es la primera conversación del chat de la app.",
            inputSchema: { type: "object", properties: { cid: P_CID, pid: P_PID }, required: ["cid", "pid"] },
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            const nombre = await proyecto(almacen, e, false);
            const al = acotar(almacen, RUTAS.agente(e.cid, e.pid));
            const raiz = R.RAIZ(e.cid, e.pid);
            const metas = Object.assign({}, (await al.leer(`${raiz}/conversaciones_meta`)) || {});
            if (!metas[R.PRINCIPAL] && (await existeConv(al, e.cid, e.pid, R.PRINCIPAL))) metas[R.PRINCIPAL] = { titulo: "Primera conversación del chat de la app" };
            const aplicados = itemsPorConv(await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto/items`));
            const actual = await al.leer(`${raiz}/actual`);
            const dia = (ms) => (ms ? new Date(ms - 4 * 3600 * 1000).toISOString().slice(0, 10) : undefined);
            const salida = [];
            const espProy = await ESP.espacioProyecto(almacen, e.cid, e.pid);
            for (const conv of Object.keys(metas)) {
                if (!ID.test(conv)) continue;
                const m = metas[conv] || {};
                const RC = R.raizConv(e.cid, e.pid, conv);
                const b = await al.leer(`${RC}/borrador`);
                const costo = await al.leer(`${RC}/costos/total`).catch(() => null);
                const o = { conv, titulo: m.titulo || "(sin título)", espacio: ESP.espacioDe(m, espProy), creada: dia(m.creada), origen: m.origen === "claude" ? "Claude" : "app", abierta_en_la_app: actual === conv || undefined };
                if (m.basada_en) o.basada_en = m.basada_en;
                if (costo && (costo.usd || costo.usd === 0)) o.costo_api_usd = r2(costo.usd);
                if (b) {
                    const nb = B.normalizar(b);
                    o.borrador = { version: nb.version, total: nb.total, items: nb.capitulos.reduce((a, c) => a + c.items.length, 0) };
                    if (b.aplicado) o.aplicado = { version: b.aplicado.version, fecha: dia(b.aplicado.fecha) };
                }
                if (aplicados[conv]) o.items_en_presupuesto = aplicados[conv];
                salida.push(o);
            }
            salida.sort((a, b) => String(b.creada || "").localeCompare(String(a.creada || "")));
            return { proyecto: nombre, cotizaciones: salida };
        },
    },
    {
        def: {
            name: "abrir_cotizacion",
            title: "Abrir cotización",
            description: "Empieza o retoma una cotización en un proyecto. Sin conv ni item: crea una conversación NUEVA del Agente IA de la app (sin historial, con su propio borrador). Con conv (de listar_cotizaciones; \"principal\" es la primera del chat de la app, donde están las cotizaciones viejas) o con item (n o id de un ítem del presupuesto que aplicó el agente): retoma la conversación que lo creó y devuelve su borrador y los últimos mensajes. Siempre devuelve el id (conv), las normas del taller, la memoria del dueño, el presupuesto actual (para no duplicar) y los adjuntos del proyecto. Usá UNA conversación por chat de Claude.",
            inputSchema: { type: "object", properties: { cid: P_CID, pid: P_PID, conv: { type: "string", description: "Opcional: retomar esta conversación." }, item: { type: "string", description: "Opcional: n (posición) o id de un ítem del presupuesto: retoma la conversación que lo creó." }, titulo: { type: "string", maxLength: 60, description: "Opcional, solo para una nueva: título corto (ej. \"Stand feria\")." } }, required: ["cid", "pid"] },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            const nombre = await proyecto(almacen, e, false);
            const al = acotar(almacen, RUTAS.agente(e.cid, e.pid));
            const raiz = R.RAIZ(e.cid, e.pid);
            let conv = e.conv, nueva = false, foco = null;
            if (e.item != null && e.item !== "") {
                const items = lista(await acotar(almacen, RUTAS.presupuesto(e.cid, e.pid)).leer(`proyectos/${e.cid}/${e.pid}/presupuesto/items`));
                const k = items.findIndex((x, i) => String(i) === String(e.item) || (x.id && x.id === e.item));
                const it = items[k];
                if (!it || it.type === "chapter") falla(`no hay un ítem ${e.item} en el presupuesto`);
                if (it.origen !== "agente") falla(`el ítem «${it.desc}» no lo creó el Agente IA (se cargó a mano): para ajustarlo, abrí una cotización nueva`);
                const delItem = (it.agente && it.agente.conv) || R.PRINCIPAL;
                if (conv && conv !== delItem) falla(`ese ítem es de la conversación ${delItem}, no de ${conv}`);
                conv = delItem;
                foco = { n: k, id: it.id || undefined, desc: it.desc, version_aplicada: (it.agente && it.agente.version) || undefined, nota: "En el borrador el ítem tiene el mismo id." };
            }
            if (conv) {
                if (!ID.test(String(conv)) || !(await existeConv(al, e.cid, e.pid, conv))) falla(`no existe la conversación ${conv} en este proyecto (mirá listar_cotizaciones)`);
            } else {
                try { conv = (await API.nuevaConversacion(al, { cid: e.cid, pid: e.pid })).conv; } catch (err) { falla(err.message); }
                nueva = true;
                await al.actualizar(`${raiz}/conversaciones_meta/${conv}`, { origen: "claude", espacio: await ESP.espacioProyecto(almacen, e.cid, e.pid), ...(e.titulo ? { titulo: String(e.titulo).slice(0, 60), titulo_auto: false } : { titulo: "Cotización desde Claude" }) });
            }
            const adj = (await al.leer(`${raiz}/adjuntos`)) || {};
            const adjuntos = Object.keys(adj).sort().map((id, i) => {
                const a = adj[id];
                const o = { id, n: i + 1, tipo: a.tipo, nombre: a.nombre };
                if (a.tipo === "3d") o.medicion = `${a.resumen || ""}${a.escala ? ` · escala ${a.escala.texto || a.escala.factor}` : ""} (usá medicion_3d)`;
                if (a.resumen_lectura) o.resumen = String(a.resumen_lectura).slice(0, 1500);
                if (a.anotaciones) o.cotas_del_dueno = `origen dueño:${id}`;
                return o;
            });
            const salida = { conv, nueva, proyecto: nombre, cid: e.cid, pid: e.pid, espacio: await ESP.espacioProyecto(almacen, e.cid, e.pid), adjuntos };
            if (foco) salida.item_en_foco = foco;
            if (nueva) salida.contexto = await API.textoInicial(al, e.cid, e.pid);
            else {
                const RC = R.raizConv(e.cid, e.pid, conv);
                const b = await al.leer(`${RC}/borrador`);
                if (b) salida.borrador = B.resumen(B.normalizar(b));
                const msgs = (await al.leer(`${RC}/conversacion/mensajes`)) || {};
                salida.ultimos_mensajes = Object.keys(msgs).sort().slice(-10).map((k) => ({ id: k, rol: msgs[k].rol, texto: String(msgs[k].texto || "").slice(0, 500) }));
                const meta = await al.leer(`${raiz}/conversaciones_meta/${conv}`);
                if (meta && meta.titulo) salida.titulo = meta.titulo;
                if (meta && meta.basada_en) salida.basada_en = meta.basada_en;
                salida.items_en_presupuesto = itemsPorConv(await acotar(almacen, RUTAS.presupuesto(e.cid, e.pid)).leer(`proyectos/${e.cid}/${e.pid}/presupuesto/items`))[conv] || [];
                salida.para_ajustar = "Para cambiar la cotización sin perder esta versión, usá nueva_version (crea otra versión del presupuesto y otra conversación). Para corregirla en el lugar, armar_borrador sobre esta conv y después aplicar_al_presupuesto (actualiza los mismos ítems).";
                salida.contexto = await API.textoInicial(al, e.cid, e.pid);
            }
            salida.recordatorio = "Guardá cid, pid y conv y usalos en todo el chat. Registrá cada dato del dueño con registrar_mensaje_del_dueno antes de citarlo.";
            return salida;
        },
    },
    {
        def: {
            name: "registrar_mensaje_del_dueno",
            title: "Registrar lo que dijo el dueño",
            description: "Guarda en la conversación de la app, TEXTUAL, lo que el dueño escribió en este chat (medidas, precios, cantidades, confirmaciones, tratos, stock). Devuelve el id para citarlo como origen dueño:<id> en armar_borrador, escala_3d, guardar_en_base o aplicar_al_presupuesto. Solo palabras del dueño, nunca tuyas ni resumidas con números que él no dijo.",
            inputSchema: conProyecto({ type: "object", properties: { texto: { type: "string", maxLength: 4000, description: "Lo que dijo el dueño, tal cual (podés recortar lo que no tiene que ver)." } }, required: ["texto"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            const t = String(e.texto || "").trim();
            if (!t) falla("texto vacío");
            const al = acotar(almacen, RUTAS.agente(e.cid, e.pid));
            const id = await al.agregar(`${R.raizConv(e.cid, e.pid, e.conv)}/conversacion/mensajes`, { rol: "dueno", texto: t, fecha: almacen.ahora(), uid, via: "claude" });
            return { id, origen: `dueño:${id}` };
        },
    },
    {
        def: {
            name: "registrar_lectura_de_archivo",
            title: "Registrar lectura de un archivo del chat",
            description: "Cuando el dueño adjunta un PDF, una foto o una captura en ESTE chat, registralo con un resumen de lo que sirve para cotizar (renglones, cotas tal cual con su página, materiales, cantidades, notas del cliente). Queda como adjunto del proyecto (solo el resumen; el archivo no se sube) y devuelve el id para citar cotas: cota_plano:<id> p.<n> \"<texto tal cual>\". Una vez por archivo.",
            inputSchema: conProyecto({ type: "object", properties: {
                nombre: { type: "string", maxLength: 200 }, tipo: { type: "string", enum: ["pdf", "imagen"] },
                resumen: { type: "string", maxLength: 3000 },
            }, required: ["nombre", "tipo", "resumen"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            const al = acotar(almacen, RUTAS.agente(e.cid, e.pid));
            const id = await al.agregar(`${R.RAIZ(e.cid, e.pid)}/adjuntos`, { nombre: String(e.nombre).slice(0, 200), tipo: e.tipo, fecha: almacen.ahora(), via: "claude", conv: e.conv, sin_archivo: true, resumen_lectura: String(e.resumen).slice(0, 3000) });
            return { id, cita_como: `cota_plano:${id}${e.tipo === "pdf" ? " p.<n>" : ""} "<texto tal cual>"` };
        },
    },
    {
        def: Object.assign({}, defAgente("buscar_base"), { title: "Buscar en la base" }),
        sinProyecto: true,
        annotations: { readOnlyHint: true },
        async correr(almacen, uid, e) { return correrDelAgente("buscar_base", acotar(almacen, RUTAS.base()), uid, {}, e); },
    },
    {
        def: Object.assign({}, defAgente("medicion_3d"), { title: "Medición del 3D", inputSchema: conProyecto(defAgente("medicion_3d").input_schema, false),
            description: defAgente("medicion_3d").description + " Los 3D se adjuntan en la app (Agente IA del proyecto, 📎): el navegador los mide. Sus ids salen en abrir_cotizacion." }),
        annotations: { readOnlyHint: true },
        async correr(almacen, uid, e) { await proyecto(almacen, e, false); return correrDelAgente("medicion_3d", almacen, uid, e, sinProyecto(e)); },
    },
    {
        def: Object.assign({}, defAgente("escala_3d"), { title: "Escala del 3D", inputSchema: conProyecto(defAgente("escala_3d").input_schema, true), description: defAgente("escala_3d").description + NOTA_ORIGEN }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        async correr(almacen, uid, e) { await proyecto(almacen, e, true); return correrDelAgente("escala_3d", almacen, uid, e, sinProyecto(e)); },
    },
    {
        def: Object.assign({}, defAgente("armar_borrador"), { title: "Armar el borrador", inputSchema: conProyecto(defAgente("armar_borrador").input_schema, true), description: defAgente("armar_borrador").description + NOTA_ORIGEN }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            const r = await correrDelAgente("armar_borrador", almacen, uid, e, sinProyecto(e));
            if (r.aplicadas) {
                const ops = e.operaciones.slice(0, 80).map((o) => o && o.op).filter(Boolean);
                const cuenta = {};
                ops.forEach((o) => { cuenta[o] = (cuenta[o] || 0) + 1; });
                await anotarParaLaApp(acotar(almacen, RUTAS.agente(e.cid, e.pid)), e.cid, e.pid, e.conv, `${r.aplicadas} cambios en el borrador (${Object.keys(cuenta).map((k) => `${cuenta[k]} ${k}`).join(", ")}); total Bs ${r.borrador.total}.`);
            }
            return r;
        },
    },
    {
        def: {
            name: "ver_borrador",
            title: "Ver el borrador",
            description: "Muestra el borrador de esta cotización con los totales que calculó la herramienta. Sin \"items\": capítulos e ítems con totales y avisos. Con \"items\" (ids): también sus filas del APU y características.",
            inputSchema: conProyecto({ type: "object", properties: { items: { type: "array", items: { type: "string" } } } }, true),
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true, false);
            const b = await acotar(almacen, RUTAS.agente(e.cid, e.pid)).leer(`${R.raizConv(e.cid, e.pid, e.conv)}/borrador`);
            if (!b) return { vacio: true, aviso: "Todavía no hay borrador en esta cotización." };
            const nb = B.normalizar(b);
            const out = B.resumen(nb, Array.isArray(e.items) ? e.items : []);
            out.version = nb.version;
            if (b.aplicado) out.aplicado = { version: b.aplicado.version, fecha: b.aplicado.fecha };
            return out;
        },
    },
    {
        def: {
            name: "calcular_recargo_para_precio",
            title: "Utilidad para llegar a un precio",
            description: "Calcula qué UTILIDAD (%) le hace falta a un ítem para llegar a un precio objetivo, con sus cargas sociales e indirectos actuales. NO cambia nada: es para mostrarle al dueño. Si el dueño la aprueba, se pone con armar_borrador → item {id, recargos: {util, origen: \"dueño:<id>\"}} y se aplica. Con conv, el ítem del borrador (id de ver_borrador); sin conv, el del presupuesto (n o id). por m2: precio por metro cuadrado (si el ítem no va en m², pasá m2_por_unidad). con_impuestos: el precio objetivo incluye IVA 13% + IT 3% (como en el PDF con impuestos); sin descuento global.",
            inputSchema: { type: "object", properties: {
                cid: P_CID, pid: P_PID,
                conv: { type: "string", description: "Opcional: conversación del borrador. Sin conv, el presupuesto aplicado." },
                item: { type: "string", description: "Con conv: id del ítem del borrador. Sin conv: n o id del ítem del presupuesto." },
                precio_objetivo: { type: "number", description: "Precio al que tiene que llegar (Bs), por m2 o por unidad." },
                por: { type: "string", enum: ["m2", "und"], description: "m2: el precio es por metro cuadrado. und: por la unidad del ítem." },
                con_impuestos: { type: "boolean", description: "true: el precio objetivo ya incluye IVA 13% + IT 3%." },
                m2_por_unidad: { type: "number", description: "Solo con por m2 si la unidad del ítem no es m²: m² que tiene una unidad (ej. un bastidor de 2 × 1,5 m = 3)." },
            }, required: ["cid", "pid", "item", "precio_objetivo", "por"] },
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, !!e.conv, false);
            const LX = require("../agente/compartido/lector-3d.js");
            let it, apu, de;
            if (e.conv) {
                const b = await acotar(almacen, RUTAS.agente(e.cid, e.pid)).leer(`${R.raizConv(e.cid, e.pid, e.conv)}/borrador`);
                if (!b) falla("esta cotización no tiene borrador");
                const nb = B.normalizar(b); B.calcularTotales(nb, null);
                nb.capitulos.forEach((c) => c.items.forEach((x) => { if (x.id === e.item) it = x; }));
                if (!it) falla(`no hay un ítem ${e.item} en el borrador (mirá ver_borrador)`);
                const ri = it.recargos || nb.recargos || {};
                apu = { mat: it.apu.mat, mo: it.apu.mo, eq: it.apu.eq, sub: it.apu.sub, cs: ri.cs, ind: ri.ind, util: ri.util, signo: it.signo === "negativo" ? -1 : 1 };
                de = it.recargos ? "propios del ítem" : "generales del borrador";
            } else {
                const pres = (await acotar(almacen, RUTAS.presupuesto(e.cid, e.pid)).leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
                const todas = V.comoLista(pres.items);
                const k = todas.findIndex((x, i) => x && (String(i) === String(e.item) || (x.id && x.id === e.item)));
                it = todas[k];
                if (!it || it.type === "chapter" || !it.apu) falla(`no hay un ítem ${e.item} con APU en el presupuesto (mirá ver_presupuesto)`);
                apu = Object.assign({}, it.apu, { mat: lista(it.apu.mat), mo: lista(it.apu.mo), eq: lista(it.apu.eq), sub: lista(it.apu.sub) });
                de = "del APU del presupuesto";
            }
            const objetivo = Number(e.precio_objetivo);
            if (!(objetivo > 0)) falla("precio_objetivo tiene que ser mayor a 0");
            const und = String(it.und || "").toLowerCase().replace(/\s/g, "");
            let factor = 1;
            if (e.por === "m2" && !/^(m2|m²|mt2|mts2)$/.test(und)) {
                factor = Number(e.m2_por_unidad);
                if (!(factor > 0)) falla(`el ítem va en "${it.und || "sin unidad"}", no en m²: pasá m2_por_unidad (m² de una unidad) para calcular por m2`);
            }
            const imp = e.con_impuestos === true ? 1.16 : 1;
            const puObjetivo = objetivo * factor / imp;
            const util = B.utilParaPu(apu, puObjetivo);
            if (util == null) falla("el APU del ítem da 0: no se puede calcular la utilidad");
            const puActual = LX.calcPu(apu);
            const puNuevo = LX.calcPu(Object.assign({}, apu, { util }));
            const r2 = (x) => Math.round(x * 100) / 100;
            return { item: it.desc, unidad: it.und, recargos_actuales: { cs: apu.cs, ind: apu.ind, util: apu.util, de },
                pu_actual: puActual, precio_actual: { [`por_${e.por}`]: r2(puActual / factor * imp), con_impuestos: imp > 1 },
                utilidad_necesaria: util, pu_con_esa_utilidad: puNuevo, precio_resultante: { [`por_${e.por}`]: r2(puNuevo / factor * imp), con_impuestos: imp > 1 },
                aviso: util < 0 ? "La utilidad sale NEGATIVA: a ese precio el ítem da pérdida con sus costos e indirectos actuales." : undefined,
                redondeo: r2(puNuevo / factor * imp) !== r2(objetivo) ? `El pu se redondea a centavos, así que el precio queda en ${r2(puNuevo / factor * imp)} (no exactamente ${r2(objetivo)}).` : undefined,
                nota: "No se aplicó nada. Si el dueño la aprueba: armar_borrador → op item {id, recargos: {util, origen: \"dueño:<id>\"}} → aplicar_al_presupuesto." };
        },
    },
    {
        def: {
            name: "nueva_version",
            title: "Nueva versión de una cotización",
            description: "Crea una VERSIÓN nueva del presupuesto (ej. \"V2 – económica\") y una conversación nueva del agente para ajustarla, sin perder la anterior. NO copia ítems por defecto: items_a_copiar \"ninguno\" (por defecto) = la versión nace VACÍA y sus ítems son los que apliques con aplicar_al_presupuesto desde el borrador de la conversación nueva (así no se duplican); \"todos\" = copia la versión de trabajo entera; o la lista de ítems (n o id, de ver_presupuesto) a copiar, con sus capítulos. Preguntale al dueño qué ítems pasan si no está claro. Lo copiado (capítulos, ítems, APU, características e imágenes; sin lo de producción ni licitaciones) queda en una versión BORRADOR, que no suma al total ni sale en el PDF hasta que el dueño la active o la apruebe (activar_version / aprobar_version). En el agente: copia el borrador de esta conversación con ids nuevos, que son los mismos de las filas copiadas, así aplicar_al_presupuesto desde la conv nueva actualiza ESA versión (no toca la anterior ni duplica). Se copian los mensajes del dueño, así sus orígenes dueño:<id> siguen valiendo. Los capítulos no se renombran.",
            inputSchema: conProyecto({ type: "object", properties: {
                titulo: { type: "string", maxLength: 60, description: "Nombre de la versión, ej. \"V2 – económica\"." },
                nota: { type: "string", maxLength: 300, description: "Opcional: qué cambia en esta versión." },
                items_a_copiar: { description: "\"ninguno\" (por defecto: versión vacía, se llena al aplicar el borrador), \"todos\" (toda la versión de trabajo) o lista de ítems (n o id) a copiar con sus capítulos.",
                    anyOf: [{ type: "string", enum: ["ninguno", "todos"] }, { type: "array", items: { type: "string" }, maxItems: 500 }] },
                copiar_items: { type: "boolean", description: "Viejo: true = items_a_copiar \"todos\", false = \"ninguno\". Usá items_a_copiar." },
                idempotencia: { type: "string", minLength: 6, maxLength: 200, description: "Opcional: clave única del pedido (repetirla no crea otra versión)." },
            }, required: ["titulo"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true, false);
            const al = acotar(almacen, RUTAS.agente(e.cid, e.pid));
            const raiz = R.RAIZ(e.cid, e.pid);
            const RCb = R.raizConv(e.cid, e.pid, e.conv);
            const base = await al.leer(`${RCb}/borrador`);
            if (!base) falla("esa conversación no tiene borrador para copiar");
            const titulo = String(e.titulo).trim().slice(0, 60);
            if (!titulo) falla("falta el título de la versión");
            let conv;
            try { conv = (await API.nuevaConversacion(al, { cid: e.cid, pid: e.pid })).conv; } catch (err) { falla(err.message); }
            const nb = B.normalizar(JSON.parse(JSON.stringify(base)));
            const versionBase = nb.version || 0;
            const mapaIds = {};   // id viejo → id nuevo (borrador y filas copiadas del presupuesto)
            nb.capitulos.forEach((c) => {
                const nc = al.nuevaClave(); if (c.id) mapaIds[c.id] = nc; c.id = nc;
                c.items.forEach((it) => { const ni = al.nuevaClave(); if (it.id) mapaIds[it.id] = ni; it.id = ni; });
            });
            delete nb.aplicado;
            nb.version = 1;
            nb.basado_en = { conv: e.conv, version: versionBase };
            B.calcularTotales(nb, null);
            nb.actualizado = al.ahora();
            const RC = R.raizConv(e.cid, e.pid, conv);
            // mensajes del dueño con las mismas claves: sus orígenes dueño:<id> siguen siendo válidos en la versión nueva
            const msgs = (await al.leer(`${RCb}/conversacion/mensajes`)) || {};
            const delDueno = {};
            Object.keys(msgs).forEach((k) => { if (msgs[k] && msgs[k].rol === "dueno") delDueno[k] = Object.assign({}, msgs[k], { copiado_de: e.conv }); });
            if (Object.keys(delDueno).length) await al.actualizar(`${RC}/conversacion/mensajes`, delDueno);
            await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: al.ahora(), texto: `📄 «${titulo}»: copia del borrador v${versionBase} de otra conversación, hecha desde Claude. Al aplicarla, sus ítems entran aparte.` });
            await al.escribir(`${RC}/borrador`, JSON.parse(JSON.stringify(nb)));
            // la versión en el presupuesto: copia de la de trabajo (o vacía si todavía no hay nada aplicado)
            const pres = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
            const todas = V.comoLista(pres.items);
            const desde = V.deTrabajo(pres.versiones, todas);
            let elegir = e.items_a_copiar != null ? e.items_a_copiar : e.copiar_items === true ? "todos" : "ninguno";
            if (typeof elegir === "string" && !["ninguno", "todos"].includes(elegir)) elegir = [elegir];
            if (Array.isArray(elegir) && !elegir.length) elegir = "ninguno";
            const conFilas = elegir !== "ninguno" && V.filas(todas, desde).length > 0;
            const ver = await operarVersiones(almacen, uid, { cid: e.cid, pid: e.pid, op: conFilas ? "duplicar" : "crear", desde: conFilas ? desde : undefined, nombre: titulo,
                seleccion: conFilas && Array.isArray(elegir) ? elegir.map(String) : undefined,
                nota: e.nota || `Desde Claude (conversación ${conv})`, conv, mapa_ids: mapaIds, idempotencia: e.idempotencia ? `nueva_version-${e.idempotencia}` : `nueva_version-${conv}` });
            await al.actualizar(`${raiz}/conversaciones_meta/${conv}`, { titulo, titulo_auto: false, origen: "claude", basada_en: e.conv, version_base: versionBase, version_id: ver.version_id, espacio: await ESP.espacioProyecto(almacen, e.cid, e.pid) });
            return { conv, titulo, basada_en: e.conv, version_base: versionBase, borrador: B.resumen(nb),
                version_presupuesto: { version_id: ver.version_id, nombre: ver.nombre, estado: "borrador", copia_de: conFilas ? desde : undefined, filas_copiadas: ver.copiadas || 0, vacia: !conFilas || undefined, respaldo: ver.respaldo },
                versiones: (ver.versiones || []).map((v) => ({ version_id: v.id, nombre: v.nombre, estado: v.estado, total: r2(v.total) })),
                siguiente: `Usá esta conv en el resto del chat. Ajustá con armar_borrador (los ids de ítems son nuevos: están en el borrador). Cuando el dueño diga "aplicalo", aplicar_al_presupuesto: entra en esta versión${conFilas ? "" : " (está vacía: sus ítems son los que apliques)"}. La versión nueva NO suma hasta que el dueño la active (activar_version) o la apruebe (aprobar_version).` };
        },
    },
    {
        def: {
            name: "aplicar_al_presupuesto",
            title: "Aplicar al presupuesto",
            description: "Pasa el borrador de esta cotización al presupuesto del proyecto, con la MISMA lógica del botón \"Aplicar al presupuesto\" de la app: lo nuevo va al final, lo ya aplicado (mismo id) se actualiza en su lugar sin reordenar, alternativas y \"por confirmar\" quedan apagadas (no suman), los créditos (signo negativo) restan, y los ítems con supuestos sin confirmar no se pasan. Si el presupuesto tiene versiones, entra en la versión de esta conversación (la que creó nueva_version) o, si no tiene, en version_id o en la de trabajo. Nunca mueve ítems de otra versión: si un ítem del borrador ya está aplicado en otra versión, avisa (para otra versión, nueva_version). Antes guarda una copia del presupuesto en /respaldos_agente. Solo con la confirmación explícita del dueño (dueño:<id> de su mensaje \"aplicalo\").",
            inputSchema: conProyecto({ type: "object", properties: {
                confirmacion: { type: "string", description: "dueño:<id del mensaje donde el dueño pide aplicar>." },
                con_capitulos: { type: "boolean", description: "Por defecto true." },
                version_id: { type: "string", description: "Opcional: versión del presupuesto donde entra (de ver_presupuesto → versiones). Si la conversación ya es de una versión (nueva_version), tiene que ser esa." },
            }, required: ["confirmacion"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const RC = R.raizConv(e.cid, e.pid, e.conv);
            const o = N.parsearOrigen(e.confirmacion);
            const msgs = (await al.leer(`${RC}/conversacion/mensajes`)) || {};
            const ref = o && o.tipo === "dueño" ? String(o.ref).split(/\s/)[0] : null;
            if (!ref || !msgs[ref] || msgs[ref].rol !== "dueno") falla("hace falta la confirmación del dueño: registrá su mensaje (\"aplicalo\") con registrar_mensaje_del_dueno y pasá dueño:<id>");
            if (msgs[ref].copiado_de) falla("esa confirmación es de la versión anterior: el dueño tiene que confirmar de nuevo en esta (registrá su \"aplicalo\")");
            const borr = await al.leer(`${RC}/borrador`);
            if (!borr) falla("no hay borrador en esta cotización");
            const nb = B.normalizar(borr);
            const ahora = almacen.ahora();
            const meta = await al.leer(`${R.RAIZ(e.cid, e.pid)}/conversaciones_meta/${e.conv}`);
            // versión del presupuesto donde entra: la de esta conversación (nueva_version) o, si no, la de trabajo
            const presV = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
            const todasV = V.comoLista(presV.items);
            let vid = null;
            if (e.version_id && meta && meta.version_id && String(e.version_id) !== meta.version_id)
                falla(`esta cotización es de la versión ${meta.version_id}: para llevarla a ${e.version_id}, nueva_version (o abrí la cotización de esa versión con listar_cotizaciones)`);
            if (presV.versiones || (meta && meta.version_id) || e.version_id) {
                vid = (meta && meta.version_id) || (e.version_id ? String(e.version_id) : null) || V.deTrabajo(presV.versiones, todasV);
                const vv = V.buscar(presV.versiones, vid, todasV);
                if (!vv) falla(`la versión ${vid} de esta cotización ya no existe en el presupuesto`);
                if (vv.estado === "archivada") falla(`la versión «${vv.nombre}» está archivada: pedile al dueño que la desarchive en la app, o abrí otra cotización`);
            }
            const items = B.aItemsPresupuesto(nb, { conv: e.conv, capitulos: e.con_capitulos !== false, fecha: ahora, version_id: vid });
            if (vid) {
                // un ítem ya aplicado en OTRA versión no se trae a ésta (se movería de versión): se avisa
                const vidsV = V.vids(todasV);
                const ajenos = items.filter((it) => it.id && todasV.some((x, n) => x && x.id === it.id && vidsV[n] !== vid) && !todasV.some((x, n) => x && x.id === it.id && vidsV[n] === vid));
                if (ajenos.length) falla(`estos ítems del borrador ya están aplicados en otra versión: ${ajenos.slice(0, 8).map((x) => `«${x.desc || x.name}»`).join(", ")}. No se mueven de versión: para cotizar otra versión usá nueva_version (items_a_copiar "ninguno").`);
            }
            const nItems = items.filter((x) => x.type === "item").length;
            const pendientes = [];
            nb.capitulos.forEach((c) => c.items.forEach((it) => { if (B.supuestosPendientes(it)) pendientes.push(it.desc); }));
            // capítulos del borrador con el id de uno que ya está en el presupuesto (de la app u otra conversación): se renombran en su lugar
            const vidsR = V.vids(todasV), vidR = vid || V.deTrabajo(presV.versiones, todasV);
            const renombres = nb.capitulos.map((c) => {
                const n = todasV.findIndex((x, k) => x && x.type === "chapter" && c.id && x.id === c.id && (!presV.versiones || vidsR[k] === vidR));
                const nombre = String(c.nombre || "").toUpperCase();
                return n >= 0 && todasV[n].name !== nombre ? { n, id: c.id, antes: todasV[n].name || "", nombre } : null;
            }).filter(Boolean);
            if (!nItems && !renombres.length) falla("no hay ítems listos para aplicar" + (pendientes.length ? ` (con supuestos sin confirmar: ${pendientes.join(", ")}; confirmalos con armar_borrador → confirmar_supuestos)` : ""));
            const rutaPres = `proyectos/${e.cid}/${e.pid}/presupuesto`;
            const pres = (await al.leer(rutaPres)) || {};
            const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
            const base = `proyectos/${e.cid}/${e.pid}`;
            const alRef = acotar(almacen, RUTAS.aplicar(e.cid, e.pid).concat(ORD.RUTAS_REF));
            const refs = await ORD.leerReferencias(alRef, base);
            const respaldo = await al.agregar(`respaldos_agente/${dia}`, { ruta: rutaPres, antes: pres.items ? JSON.stringify(pres.items) : null, referencias_antes: JSON.stringify(refs), motivo: "aplicar_al_presupuesto (conector Claude)", conv: e.conv, version: nb.version, fecha: ahora, uid });
            const r = B.aplicarAlPresupuesto(V.comoLista(pres.items), items);   // con huecos: nada se corre de lugar
            // el orden del borrador (16/12): lo nuevo queda en su lugar (no al final) y lo que se movió en el borrador se
            // mueve igual; licitaciones, cronograma y artes se reubican para seguir apuntando al mismo ítem
            let datos = r.data, cambiosRef = {}, ordenado;
            renombres.forEach((x) => { const k = datos.findIndex((y) => y && y.type === "chapter" && y.id === x.id); if (k >= 0) datos[k] = Object.assign({}, datos[k], { name: x.nombre }); });
            try {
                const vidO = vid || V.deTrabajo(presV.versiones, todasV);
                const movs = ORD.movimientosDelBorrador(nb, datos, vidO, new Set(items.filter((x) => x.type === "item").map((x) => x.id)));
                const plan = movs.length ? ORD.planear(datos, vidO, movs) : null;
                if (plan && Object.keys(plan.mapa).length) {
                    datos = ORD.reordenar(datos, plan, vidO, !!presV.versiones);
                    cambiosRef = ORD.cambiosReferencias(base, refs, plan.mapa);
                    ordenado = plan.hechos;
                    // un capítulo que entró recién y quedó sin ítems (todos fueron debajo de ítems de otro capítulo) no se deja vacío
                    const antes = new Set(V.comoLista(pres.items).map((x) => x && x.id).filter(Boolean));
                    ORD.bloques(datos, vidO).capitulos.forEach((c) => { if (!c.items.length && c.cap.item.id && !antes.has(c.cap.item.id)) datos[c.cap.n] = null; });
                }
            } catch (err) { if (!(err instanceof ORD.ErrorOrden)) throw err; ordenado = [`no se pudo ordenar: ${err.message}`]; }
            await alRef.actualizarVarios(Object.assign({ [`${rutaPres}/items`]: JSON.parse(JSON.stringify(datos)) }, cambiosRef));
            await al.escribir(`${RC}/borrador/aplicado`, { fecha: ahora, version: nb.version, agregados: r.agregados, actualizados: r.actualizados, por: uid, via: "claude" });
            await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: ahora, texto: `✅ Borrador v${nb.version} aplicado al presupuesto desde Claude: ${r.agregados} ítems nuevos${r.actualizados ? `, ${r.actualizados} actualizados` : ""} (Bs ${nb.total}).` });
            let anterior, enVersion;
            if (vid) {
                const vv = V.buscar(presV.versiones, vid, todasV);
                const suma = vid === V.deTrabajo(presV.versiones, todasV);
                enVersion = { version_id: vid, nombre: vv.nombre, estado: vv.estado, suma_al_proyecto: suma,
                    nota: suma ? undefined : "Esta versión no suma al total del proyecto ni sale en el PDF hasta que el dueño la active o la apruebe (activar_version / aprobar_version)." };
            }
            if (meta && meta.basada_en && !(meta && meta.version_id)) {
                const prendidos = (itemsPorConv(r.data)[meta.basada_en] || []).filter((x) => x.activo);
                if (prendidos.length) {
                    anterior = { conv: meta.basada_en, items_prendidos: prendidos,
                        siguiente: "Los ítems de la versión anterior siguen sumando al total. Preguntale al dueño si los apaga (el ojo: no se borran) y, si dice que sí, proponer_apagar_items con sus ids → confirmar_propuesta." };
                }
            }
            return { ok: true, agregados: r.agregados, actualizados: r.actualizados, total_borrador: nb.total, orden: ordenado,
                capitulos_renombrados: renombres.length ? renombres.map((x) => `«${x.antes}» → «${x.nombre}»`) : undefined, respaldo: `respaldos_agente/${dia}/${respaldo}`, version_anterior: anterior, version: enVersion,
                no_aplicados_por_supuestos: pendientes.length ? pendientes : undefined,
                recargos_conservados: r.recargos_conservados.length ? { items: r.recargos_conservados.map((x) => ({ id: x.id, desc: x.desc, recargos: `${x.recargos.cs}/${x.recargos.ind}/${x.recargos.util} % cs/ind/util`, pu: x.pu })),
                    nota: "Estos ítems tenían recargos puestos a mano en la app: se conservaron (el borrador no traía recargos propios para ellos). Contale al dueño. Si quiere cambiarlos: armar_borrador → item con recargos {cs, ind, util, origen: dueño:<id>} y aplicar de nuevo." } : undefined,
                aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue antes de editarlo (si no, su pantalla vieja puede pisar estos cambios)." };
        },
    },
    {
        def: {
            name: "proponer_apagar_items",
            title: "Proponer apagar o prender ítems",
            description: "Paso 1 de 2 para apagar (o volver a prender) ítems del presupuesto con el ojo: un ítem apagado no suma al total ni sale en el PDF, pero NO se borra. Sirve para cualquier versión, también una que no es la activa: con version_id, los ítems se buscan en esa versión (y items [\"todos\"] toma todos los ítems de esa versión). No cambia nada: guarda una PROPUESTA con la lista exacta (n, nombre, estado actual) y devuelve su id. Mostrale la lista al dueño; si dice que sí, registrá su mensaje y llamá confirmar_propuesta con el id. Vence en 24 h.",
            inputSchema: { type: "object", properties: {
                cid: P_CID, pid: P_PID,
                items: { type: "array", items: { type: "string" }, description: "n (posición) o id de cada ítem del presupuesto (hasta 100). Con version_id, [\"todos\"] = todos los ítems de esa versión." },
                accion: { type: "string", enum: ["apagar", "prender"], description: "Por defecto apagar." },
                version_id: { type: "string", description: "Opcional: versión del presupuesto (de ver_presupuesto → versiones) donde están los ítems; puede ser una que no es la activa." },
                motivo: { type: "string", maxLength: 300, description: "Ej. \"reemplazados por la Versión 2 – económica\"." },
            }, required: ["cid", "pid", "items", "motivo"] },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, false);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const prender = e.accion === "prender";
            if (!e.items.length || e.items.length > 100) falla("items: de 1 a 100");
            const items = V.comoLista(await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto/items`));   // con huecos: n = posición real (la de ver_presupuesto)
            let refs = e.items, deVersion = null, vVer = null;
            if (e.version_id) {
                const pres = { versiones: await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto/versiones`) };
                vVer = pres.versiones ? V.buscar(pres.versiones, String(e.version_id), items) : null;
                if (!vVer) falla(`no existe la versión ${e.version_id} (mirá ver_presupuesto → versiones)`);
                deVersion = new Set(V.filas(items, String(e.version_id)).filter((f) => f.item && f.item.type !== "chapter").map((f) => f.n));
                if (refs.length === 1 && String(refs[0]).toLowerCase() === "todos") refs = [...deVersion].map(String);
                if (!refs.length) falla(`la versión ${e.version_id} no tiene ítems`);
                if (refs.length > 100) falla("items: de 1 a 100");
            } else if (refs.some((r) => String(r).toLowerCase() === "todos")) falla("\"todos\" necesita version_id");
            const cambios = [], sinCambio = [];
            const vistos = {};
            refs.forEach((ref) => {
                const k = items.findIndex((x, i) => (String(i) === String(ref) || (x && x.id && x.id === ref)) && (!deVersion || deVersion.has(i)));
                const it = items[k];
                if (!it || it.type === "chapter") falla(deVersion ? `no hay un ítem ${ref} en la versión ${e.version_id}` : `no hay un ítem ${ref} en el presupuesto`);
                if (vistos[k]) return;
                vistos[k] = true;
                const activo = it.activo !== false;
                const fila = { n: k, id: it.id || null, desc: it.desc || "", total: r2((parseFloat(it.pu) || 0) * (parseFloat(it.cant) || 0)) };
                if (activo === !prender) cambios.push(fila); else sinCambio.push(fila);
            });
            if (!cambios.length) return { propuesta: null, aviso: `Esos ítems ya están ${prender ? "prendidos" : "apagados"}: no hay nada que proponer.` };
            const ahora = almacen.ahora();
            const id = await al.agregar(`proyectos/${e.cid}/${e.pid}/agente/propuestas`, { tipo: prender ? "prender_items" : "apagar_items", items: cambios, motivo: String(e.motivo).slice(0, 300), version_id: e.version_id ? String(e.version_id) : null, creada: ahora, vence: ahora + 24 * 3600 * 1000, estado: "pendiente", uid });
            const verbo = prender ? "Prender" : "Apagar";
            return { propuesta: id, version: vVer ? { version_id: String(e.version_id), nombre: vVer.nombre, estado: vVer.estado } : undefined, cambios: cambios.map((x) => `${verbo} n ${x.n} «${x.desc}» (Bs ${x.total})`), ya_estaban: sinCambio.length ? sinCambio.map((x) => `n ${x.n} «${x.desc}»`) : undefined,
                efecto_en_total: r2(cambios.reduce((a, x) => a + x.total, 0) * (prender ? 1 : -1)),
                como_confirmar: `Mostrale esta lista al dueño (propuesta ${id}). Si dice que sí, registrá su respuesta con registrar_mensaje_del_dueno y llamá confirmar_propuesta {propuesta: "${id}", confirmacion: "dueño:<id>"}. Nada cambió todavía.` };
        },
    },
    {
        def: {
            name: "proponer_ordenar",
            title: "Proponer ordenar el presupuesto",
            description: "Paso 1 de 2 para ORDENAR el presupuesto, con la lógica del botón \"Mover\" de la app: mover ítems a otro capítulo o a un lugar exacto, y reordenar capítulos. No cambia nada: guarda una PROPUESTA con el orden resultante (capítulos con sus ítems y su n nuevo) y devuelve su id. Mostrásela al dueño; si dice que sí, registrá su mensaje y llamá confirmar_propuesta. Trabaja sobre la versión de trabajo o version_id; solo cambia el orden (no precios ni ids) y las filas de otras versiones no se mueven. Las licitaciones, el cronograma y las artes de producción se reubican para seguir apuntando al mismo ítem. Vence en 24 h.",
            inputSchema: { type: "object", properties: {
                cid: P_CID, pid: P_PID,
                version_id: { type: "string", description: "Opcional: versión (de ver_presupuesto → versiones). Por defecto, la de trabajo." },
                movimientos: { type: "array", minItems: 1, maxItems: 100, description: "En orden. Ítem: {item, capitulo?, debajo_de?, arriba_de?, posicion?: \"inicio\"|\"fin\"} (item, debajo_de y arriba_de: id o n de ver_presupuesto; capitulo: id, n o nombre). Capítulo entero: {capitulo, debajo_de_capitulo: <capítulo> | \"inicio\"}.",
                    items: { type: "object", properties: {
                        item: { type: "string" }, capitulo: { type: "string" }, debajo_de: { type: "string" }, arriba_de: { type: "string" },
                        posicion: { type: "string", enum: ["inicio", "fin"] }, debajo_de_capitulo: { type: "string" } } } },
                motivo: { type: "string", maxLength: 300, description: "Ej. \"patas debajo de su bastidor\"." },
            }, required: ["cid", "pid", "movimientos", "motivo"] },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, false);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const pres = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
            const items = V.comoLista(pres.items);
            const vid = e.version_id ? String(e.version_id) : V.deTrabajo(pres.versiones, items);
            const vv = pres.versiones ? V.buscar(pres.versiones, vid, items) : null;
            if (pres.versiones && !vv) falla(`no existe la versión ${vid} (mirá ver_presupuesto → versiones)`);
            if (!pres.versiones && e.version_id && vid !== "v1") falla("este presupuesto no tiene versiones: no hace falta version_id");
            let plan;
            try { plan = ORD.planear(items, vid, e.movimientos); } catch (err) { if (err instanceof ORD.ErrorOrden) falla(err.message); throw err; }
            if (!Object.keys(plan.mapa).length) return { propuesta: null, aviso: "Con esos movimientos el orden queda igual: no hay nada que proponer.", orden: ORD.vistaPrevia(plan) };
            const at = await VER.atadurasItems(acotar(almacen, VER.RUTAS), `proyectos/${e.cid}/${e.pid}`, items, Object.keys(plan.mapa).map(Number).filter((n) => items[n] && items[n].type !== "chapter"));
            const ahora = almacen.ahora();
            // foto de las filas de la versión: si cambia algo antes de confirmar, la propuesta no se aplica
            const foto = plan.slots.map((n) => [n, items[n].id || null, items[n].type === "chapter" ? "§" + (items[n].name || "") : (items[n].desc || "")]);
            const id = await al.agregar(`proyectos/${e.cid}/${e.pid}/agente/propuestas`, { tipo: "ordenar", version_id: vid, movimientos: JSON.parse(JSON.stringify(e.movimientos)), foto: JSON.stringify(foto),
                hechos: plan.hechos, motivo: String(e.motivo).slice(0, 300), creada: ahora, vence: ahora + 24 * 3600 * 1000, estado: "pendiente", uid });
            return { propuesta: id, version: vv ? { version_id: vid, nombre: vv.nombre, estado: vv.estado } : undefined,
                cambios: plan.hechos, orden_resultante: ORD.vistaPrevia(plan),
                se_reubican: at.length ? at.map((a) => `${a.tipo}${a.nombre ? " «" + a.nombre + "»" : ""} de «${a.desc}» (sigue apuntando al mismo ítem)`) : undefined,
                como_confirmar: `Mostrale el orden resultante al dueño (propuesta ${id}). Si dice que sí, registrá su respuesta con registrar_mensaje_del_dueno y llamá confirmar_propuesta {propuesta: "${id}", confirmacion: "dueño:<id>"}. Nada cambió todavía.` };
        },
    },
    {
        def: {
            name: "proponer_renombrar_capitulo",
            title: "Proponer renombrar un capítulo",
            description: "Paso 1 de 2 para RENOMBRAR un capítulo del presupuesto, lo haya creado la app, otra conversación o esta (ej. \"EXTRAS\" → \"PRE EVENTO DEL 17/12\"). No cambia nada: guarda una PROPUESTA y devuelve su id. Mostrásela al dueño; si dice que sí, registrá su mensaje y llamá confirmar_propuesta. Trabaja sobre la versión de trabajo o version_id. Solo cambia el nombre (no ítems, orden ni precios). Vence en 24 h.",
            inputSchema: { type: "object", properties: {
                cid: P_CID, pid: P_PID,
                version_id: { type: "string", description: "Opcional: versión (de ver_presupuesto → versiones). Por defecto, la de trabajo." },
                capitulo: { type: "string", description: "id, n o nombre actual del capítulo (de ver_presupuesto)." },
                nombre_nuevo: { type: "string", maxLength: 120 },
                motivo: { type: "string", maxLength: 300 },
            }, required: ["cid", "pid", "capitulo", "nombre_nuevo"] },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, false);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const pres = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
            const items = V.comoLista(pres.items);
            const vid = e.version_id ? String(e.version_id) : V.deTrabajo(pres.versiones, items);
            const vv = pres.versiones ? V.buscar(pres.versiones, vid, items) : null;
            if (pres.versiones && !vv) falla(`no existe la versión ${vid} (mirá ver_presupuesto → versiones)`);
            const nuevo = String(e.nombre_nuevo || "").replace(/\s+/g, " ").trim().slice(0, 120);
            if (!nuevo) falla("falta nombre_nuevo");
            let c;
            try { c = ORD.capitulo(items, vid, e.capitulo, "capitulo"); } catch (err) { if (err instanceof ORD.ErrorOrden) falla(err.message); throw err; }
            const antes = c.cap.item.name || "";
            if (antes === nuevo) return { propuesta: null, aviso: `El capítulo ya se llama «${nuevo}».` };
            const ahora = almacen.ahora();
            const id = await al.agregar(`proyectos/${e.cid}/${e.pid}/agente/propuestas`, { tipo: "renombrar_capitulo", version_id: vid, n: c.cap.n, id: c.cap.item.id || null, nombre_antes: antes, nombre_nuevo: nuevo,
                motivo: String(e.motivo || "").slice(0, 300), creada: ahora, vence: ahora + 24 * 3600 * 1000, estado: "pendiente", uid });
            return { propuesta: id, version: vv ? { version_id: vid, nombre: vv.nombre, estado: vv.estado } : undefined,
                cambio: `n ${c.cap.n}: «${antes}» → «${nuevo}» (${c.items.length} ítems, no cambian)`,
                como_confirmar: `Mostrale el cambio al dueño (propuesta ${id}). Si dice que sí, registrá su respuesta con registrar_mensaje_del_dueno y llamá confirmar_propuesta {propuesta: "${id}", confirmacion: "dueño:<id>"}. Nada cambió todavía.` };
        },
    },
    {
        def: {
            name: "confirmar_propuesta",
            title: "Confirmar una propuesta",
            description: "Paso 2 de 2: aplica una propuesta (de proponer_apagar_items, proponer_ordenar o proponer_renombrar_capitulo) SOLO con la confirmación explícita del dueño: su mensaje registrado DESPUÉS de la propuesta (dueño:<id>), que no haya confirmado otra. Verifica que el presupuesto no haya cambiado desde la propuesta, guarda una copia en /respaldos_agente y deja aviso en la conversación. Un solo uso.",
            inputSchema: conProyecto({ type: "object", properties: {
                propuesta: { type: "string", description: "Id de la propuesta." },
                confirmacion: { type: "string", description: "dueño:<id del mensaje donde el dueño dice que sí>." },
                version_id: { type: "string", description: "Opcional: versión de la propuesta (si no coincide, no se aplica)." },
            }, required: ["propuesta", "confirmacion"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const RC = R.raizConv(e.cid, e.pid, e.conv);
            const { prop, ref, ahora, rutaP } = await tomarPropuesta(almacen, al, e, ["apagar_items", "prender_items", "ordenar", "renombrar_capitulo"], "confirmar_eliminacion");
            if (prop.tipo === "ordenar") return confirmarOrden(almacen, al, e, uid, { prop, ref, ahora, rutaP, RC });
            if (prop.tipo === "renombrar_capitulo") return confirmarRenombre(almacen, al, e, uid, { prop, ref, ahora, rutaP, RC });
            const rutaItems = `proyectos/${e.cid}/${e.pid}/presupuesto/items`;
            const crudo = await al.leer(rutaItems);
            const items = V.comoLista(crudo);   // con huecos: n = posición real; al escribir no se corre nada
            const distinto = prop.items.filter((x) => { const it = items[x.n]; return !it || (it.desc || "") !== x.desc || (it.id || null) !== x.id; });
            if (distinto.length) {
                await al.actualizar(rutaP, { estado: "vencida", motivo_vencida: "el presupuesto cambió" });
                falla(`el presupuesto cambió desde la propuesta (${distinto.map((x) => "n " + x.n).join(", ")}): volvé a proponer`);
            }
            const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
            const respaldo = await al.agregar(`respaldos_agente/${dia}`, { ruta: rutaItems, antes: JSON.stringify(crudo), motivo: `confirmar_propuesta ${e.propuesta} (${prop.tipo})`, fecha: ahora, uid });
            const activo = prop.tipo === "prender_items";
            const nuevos = items.map((x, i) => (x && prop.items.some((p) => p.n === i) ? Object.assign({}, x, { activo }) : x));
            await al.escribir(rutaItems, JSON.parse(JSON.stringify(nuevos)));
            await al.actualizar(rutaP, { estado: "aplicada", aplicada: ahora, confirmacion: `dueño:${ref}`, respaldo: `respaldos_agente/${dia}/${respaldo}` });
            const texto = `${activo ? "Prendidos" : "Apagados"} ${prop.items.length} ítems del presupuesto (${prop.motivo}): ${prop.items.map((x) => `«${x.desc}»`).join(", ")}.`;
            await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: ahora, texto: `👁 ${texto}` });
            await anotarParaLaApp(al, e.cid, e.pid, e.conv, texto);
            const versiones = await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto/versiones`);
            return { ok: true, cambiados: prop.items.length, respaldo: `respaldos_agente/${dia}/${respaldo}`, ...totalItems(itemsDeTrabajo({ items: nuevos, versiones })),
                aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue antes de editarlo." };
        },
    },
    {
        def: {
            name: "proponer_eliminar_items",
            title: "Proponer eliminar ítems",
            description: "Paso 1 de 2 para BORRAR ítems del presupuesto (por ejemplo, ítems duplicados en una versión). No cambia nada: guarda una PROPUESTA con la lista exacta (n, nombre, total) y los capítulos que quedarían vacíos (también se borran), y devuelve su id. Mostrale la lista al dueño; si dice que sí, registrá su mensaje y llamá confirmar_eliminacion. Se borra dejando el lugar vacío: el resto de los ítems NO se corre (las licitaciones y el cronograma apuntan por posición). Si algún ítem tiene licitaciones, cronograma, producción o compras, NO se propone: devuelve esas ataduras; solo si el dueño, avisado de eso, insiste, repetí con confirmado_ataduras: true. Si solo hay que sacarlo del total, mejor proponer_apagar_items (no borra). CAPÍTULOS: pasá su n o id en items; si está vacío se borra; si tiene ítems devuelve la lista y el dueño decide: borrarlos con él (con_sus_items: true) o moverlos antes a otro capítulo (proponer_ordenar). Vence en 24 h.",
            inputSchema: { type: "object", properties: {
                cid: P_CID, pid: P_PID,
                version_id: { type: "string", description: "Versión del presupuesto donde están los ítems (de ver_presupuesto → versiones)." },
                items: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200, description: "n (posición) o id de cada ítem a borrar (de ver_presupuesto con esa version_id). También puede ser el n o id de un CAPÍTULO: si está vacío se borra; si tiene ítems, devuelve la lista para que el dueño decida." },
                con_sus_items: { type: "boolean", description: "Solo si el dueño decidió borrar un capítulo JUNTO con sus ítems (si no, movelos antes con proponer_ordenar)." },
                motivo: { type: "string", maxLength: 300, description: "Ej. \"duplicados al aplicar el borrador\"." },
                confirmado_ataduras: { type: "boolean", description: "Solo después de mostrarle al dueño las ataduras (licitaciones, cronograma, producción, compras) y que insista en borrar." },
            }, required: ["cid", "pid", "version_id", "items", "motivo"] },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, false);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const vid = String(e.version_id || "");
            if (!e.items || !e.items.length || e.items.length > 200) falla("items: de 1 a 200");
            const pres = (await al.leer(`proyectos/${e.cid}/${e.pid}/presupuesto`)) || {};
            const items = V.comoLista(pres.items);
            const vv = V.buscar(pres.versiones || {}, vid, items);
            if (!vv) falla(`no existe la versión ${vid} (mirá ver_presupuesto → versiones)`);
            const deVer = new Set(V.filas(items, vid).filter((f) => f.item && f.item.type !== "chapter").map((f) => f.n));
            const ns = [], capsPedidos = [], conItems = [];
            e.items.forEach((ref) => {
                const k = items.findIndex((x, i) => x && (String(i) === String(ref) || (x.id && x.id === ref)) && deVer.has(i));
                if (k >= 0) { if (!ns.includes(k)) ns.push(k); return; }
                // un CAPÍTULO (n o id): vacío se borra; con ítems, el dueño decide (borrarlos con él o moverlos antes)
                const cap = ORD.bloques(items, vid).capitulos.find((c) => String(c.cap.n) === String(ref) || (c.cap.item.id && c.cap.item.id === ref));
                if (!cap) falla(`no hay un ítem ni un capítulo ${ref} en la versión ${vid}`);
                if (!capsPedidos.includes(cap.cap.n)) capsPedidos.push(cap.cap.n);
                if (cap.items.length) {
                    if (e.con_sus_items === true) cap.items.forEach((f) => { if (!ns.includes(f.n)) ns.push(f.n); });
                    else conItems.push(cap);
                }
            });
            if (conItems.length) {
                return { propuesta: null, requiere_decision: true,
                    capitulos_con_items: conItems.map((c) => ({ capitulo: `n ${c.cap.n} «${c.cap.item.name || ""}»`, items: c.items.map((f) => `n ${f.n} «${f.item.desc || ""}» (Bs ${r2((parseFloat(f.item.pu) || 0) * (parseFloat(f.item.cant) || 0))}${f.item.activo === false ? ", apagado" : ""})`) })),
                    aviso: "Ese capítulo tiene ítems. Preguntale al dueño: ¿se borran junto con el capítulo (repetí con con_sus_items: true) o los movés antes a otro capítulo (proponer_ordenar → confirmar_propuesta, y después borrás el capítulo vacío)? Nada cambió." };
            }
            const plan = VER.planEliminar(items, ns);
            capsPedidos.forEach((n) => { if (!plan.capitulos.includes(n)) plan.capitulos.push(n); });
            plan.capitulos.sort((a, b) => a - b);
            const at = await VER.atadurasItems(acotar(almacen, VER.RUTAS), `proyectos/${e.cid}/${e.pid}`, items, plan.items);
            const filaDe = (n) => ({ n, id: items[n].id || null, desc: items[n].desc || "", total: r2((parseFloat(items[n].pu) || 0) * (parseFloat(items[n].cant) || 0)), apagado: items[n].activo === false || undefined });
            const filas = plan.items.map(filaDe);
            const caps = plan.capitulos.map((n) => ({ n, id: items[n].id || null, capitulo: items[n].name || "" }));
            if (at.length && e.confirmado_ataduras !== true) {
                return { propuesta: null, requiere_confirmacion: true, ataduras: at.map((a) => `${a.tipo}${a.nombre ? " «" + a.nombre + "»" : ""} sobre n ${a.n} «${a.desc}»`),
                    aviso: "Estos ítems ya se usan en licitaciones, cronograma, producción o compras: borrarlos deja esas cosas apuntando a un ítem que no existe. Avisale al dueño y recomendale apagarlos (proponer_apagar_items). Solo si insiste en borrar, repetí con confirmado_ataduras: true." };
            }
            const ahora = almacen.ahora();
            const id = await al.agregar(`proyectos/${e.cid}/${e.pid}/agente/propuestas`, { tipo: "eliminar_items", version_id: vid, items: filas, capitulos: caps,
                ataduras: at.length ? at.map((a) => ({ tipo: a.tipo, n: a.n, nombre: a.nombre || null })) : null, motivo: String(e.motivo).slice(0, 300), creada: ahora, vence: ahora + 24 * 3600 * 1000, estado: "pendiente", uid });
            const efecto = filas.filter((x) => !x.apagado).reduce((a, x) => a + x.total, 0);
            return { propuesta: id, version: { version_id: vid, nombre: vv.nombre, estado: vv.estado },
                eliminar: filas.map((x) => `n ${x.n} «${x.desc}» (Bs ${x.total}${x.apagado ? ", apagado" : ""})`),
                capitulos_vacios: caps.length ? caps.map((c) => `n ${c.n} «${c.capitulo}»`) : undefined,
                ataduras: at.length ? at.map((a) => `${a.tipo} sobre n ${a.n} «${a.desc}»`) : undefined,
                efecto_en_total_de_la_version: r2(-efecto),
                como_confirmar: `Mostrale esta lista al dueño (propuesta ${id}): se BORRAN, no se apagan. Si dice que sí, registrá su respuesta con registrar_mensaje_del_dueno y llamá confirmar_eliminacion {propuesta: "${id}", confirmacion: "dueño:<id>"}. Nada cambió todavía.` };
        },
    },
    {
        def: {
            name: "confirmar_eliminacion",
            title: "Confirmar eliminación de ítems",
            description: "Paso 2 de 2: borra los ítems de una propuesta de proponer_eliminar_items SOLO con la confirmación explícita del dueño: su mensaje registrado DESPUÉS de la propuesta (dueño:<id>), que no haya confirmado otra. Verifica que esos ítems no hayan cambiado, guarda una copia del presupuesto en /respaldos_agente, borra los ítems y los capítulos que quedan vacíos dejando su lugar vacío (nada se corre) y deja aviso en la conversación. Un solo uso.",
            inputSchema: conProyecto({ type: "object", properties: {
                propuesta: { type: "string", description: "Id de la propuesta (de proponer_eliminar_items)." },
                confirmacion: { type: "string", description: "dueño:<id del mensaje donde el dueño dice que sí>." },
            }, required: ["propuesta", "confirmacion"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            const al = acotar(almacen, RUTAS.aplicar(e.cid, e.pid));
            const RC = R.raizConv(e.cid, e.pid, e.conv);
            const { prop, ref, ahora, rutaP } = await tomarPropuesta(almacen, al, e, ["eliminar_items"], "confirmar_propuesta");
            prop.items = Object.values(prop.items || {});   // una propuesta solo de capítulos guarda items vacío (la base no guarda [])
            const base = `proyectos/${e.cid}/${e.pid}`;
            const pres = (await al.leer(`${base}/presupuesto`)) || {};
            const items = V.comoLista(pres.items);
            const caps = Object.values(prop.capitulos || {});
            const distinto = prop.items.filter((x) => { const it = items[x.n]; return !it || (it.desc || "") !== x.desc || (it.id || null) !== x.id; })
                .concat(caps.filter((c) => { const it = items[c.n]; return !it || it.type !== "chapter" || (it.name || "") !== c.capitulo; }));
            // ataduras nuevas desde la propuesta (una licitación hecha recién): no se borra sin avisar
            const at = await VER.atadurasItems(acotar(almacen, VER.RUTAS), base, items, prop.items.map((x) => x.n));
            const nuevas = at.filter((a) => !(prop.ataduras || []).some((b) => b.tipo === a.tipo && b.n === a.n));
            if (distinto.length || nuevas.length) {
                await al.actualizar(rutaP, { estado: "vencida", motivo_vencida: distinto.length ? "el presupuesto cambió" : "aparecieron licitaciones, cronograma o producción" });
                falla(distinto.length ? `el presupuesto cambió desde la propuesta (${distinto.map((x) => "n " + x.n).join(", ")}): volvé a proponer`
                    : `desde la propuesta se usaron esos ítems (${nuevas.map((a) => `${a.tipo} sobre n ${a.n}`).join(", ")}): volvé a proponer y avisale al dueño`);
            }
            const dia = new Date(ahora - 4 * 3600 * 1000).toISOString().slice(0, 10);
            const respaldo = await al.agregar(`respaldos_agente/${dia}`, { ruta: `${base}/presupuesto/items`, antes: JSON.stringify(pres.items || null), motivo: `confirmar_eliminacion ${e.propuesta}`, fecha: ahora, uid });
            // se borra dejando el hueco: ningún otro ítem cambia de posición
            const borrar = {};
            prop.items.forEach((x) => { borrar[x.n] = null; });
            caps.forEach((c) => { borrar[c.n] = null; });
            await al.actualizar(`${base}/presupuesto/items`, borrar);
            const nuevos = items.map((x, i) => (Object.prototype.hasOwnProperty.call(borrar, i) ? null : x));
            const deTrabajo = pres.versiones ? V.deTrabajo(pres.versiones, nuevos) : null;
            if (!pres.versiones || deTrabajo === prop.version_id) {
                // cambió la versión que suma: el total del proyecto se recalcula como en la app
                await acotar(almacen, VER.RUTAS).escribir(`${base}/presupuesto_total`, VER.totalProyecto(pres, nuevos, deTrabajo || "v1"));
            }
            await al.actualizar(rutaP, { estado: "aplicada", aplicada: ahora, confirmacion: `dueño:${ref}`, respaldo: `respaldos_agente/${dia}/${respaldo}` });
            const texto = `Eliminados ${[prop.items.length ? `${prop.items.length} ítems` : "", caps.length ? `${caps.length} capítulos` : ""].filter(Boolean).join(" y ")} de la versión ${prop.version_id} (${prop.motivo}): ${prop.items.map((x) => `«${x.desc}»`).concat(caps.map((c) => `capítulo «${c.capitulo}»`)).join(", ")}.`;
            await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: ahora, texto: `🗑 ${texto}` });
            await anotarParaLaApp(al, e.cid, e.pid, e.conv, texto);
            const vv = V.buscar(pres.versiones || {}, prop.version_id, nuevos);
            return { ok: true, eliminados: prop.items.length, capitulos_eliminados: caps.length, respaldo: `respaldos_agente/${dia}/${respaldo}`,
                version: vv ? { version_id: prop.version_id, nombre: vv.nombre, total: r2(V.total(nuevos, prop.version_id)) } : undefined,
                aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue antes de editarlo." };
        },
    },
    ...["activar", "aprobar"].map((op) => ({
        def: {
            name: `${op}_version`,
            title: op === "activar" ? "Activar una versión del presupuesto" : "Aprobar una versión del presupuesto",
            description: op === "activar"
                ? "Hace que una versión del presupuesto sea la ACTIVA: la única que suma al total del proyecto, sale en el PDF y la ve el cliente; las demás quedan guardadas y apagadas. No se puede si ya hay una aprobada (en ese caso, aprobar_version). Si hay licitaciones, compras, cronograma o producción hechas sobre la versión de trabajo anterior, la primera llamada NO cambia nada: devuelve requiere_confirmacion con la lista (mostrásela al dueño y, si dice que sí, repetí con confirmado: true y su nueva confirmación). Solo con la confirmación explícita del dueño (dueño:<id> de su mensaje). Antes guarda una copia del presupuesto en /respaldos_agente."
                : "APRUEBA una versión del presupuesto: queda como la versión de trabajo de todo el proyecto (suma, PDF, cliente, licitaciones, producción, compras, cronograma) y las demás pasan a archivadas (no se borran). Si hay licitaciones, compras, cronograma o producción hechas sobre la versión de trabajo anterior, la primera llamada NO cambia nada: devuelve requiere_confirmacion con la lista. Mostrásela al dueño y, si dice que sí, repetí con confirmado: true y su nueva confirmación (esas cosas quedan marcadas con su versión original: no se borran ni se reasignan). Solo con la confirmación explícita del dueño (dueño:<id>). Antes guarda una copia en /respaldos_agente.",
            inputSchema: conProyecto({ type: "object", properties: Object.assign({
                version_id: { type: "string", description: "Id de la versión (de ver_presupuesto → versiones)." },
                confirmacion: { type: "string", description: "dueño:<id del mensaje donde el dueño lo pide o confirma>." },
                confirmado: { type: "boolean", description: "Solo después de mostrarle al dueño la lista de requiere_confirmacion y que diga que sí." },
            }),
            required: ["version_id", "confirmacion"] }, true),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        },
        async correr(almacen, uid, e) {
            await proyecto(almacen, e, true);
            if (!ID.test(String(e.version_id || ""))) falla("version_id inválido");
            const al = acotar(almacen, RUTAS.agente(e.cid, e.pid));
            const RC = R.raizConv(e.cid, e.pid, e.conv);
            const o = N.parsearOrigen(e.confirmacion);
            const ref = o && o.tipo === "dueño" ? String(o.ref).split(/\s/)[0] : null;
            const msg = ref && ID.test(ref) ? await al.leer(`${RC}/conversacion/mensajes/${ref}`) : null;
            if (!msg || msg.rol !== "dueno") falla("hace falta la confirmación del dueño: registrá su mensaje con registrar_mensaje_del_dueno y pasá dueño:<id>");
            if (msg.copiado_de) falla("esa confirmación es de otra conversación: el dueño tiene que confirmar de nuevo en esta");
            const r = await operarVersiones(almacen, uid, { cid: e.cid, pid: e.pid, op, version_id: e.version_id, confirmado: e.confirmado === true,
                motivo: `${op}_version desde Claude (dueño:${ref})`, idempotencia: `mcp-${op}-${e.pid}-${e.version_id}-${ref}${e.confirmado === true ? "-conf" : ""}` });
            if (r.requiere_confirmacion) {
                return { ok: false, requiere_confirmacion: true, version_anterior: r.version_anterior,
                    atado_a_la_version_anterior: r.ataduras.map((a) => `${a.tipo}: ${a.nombre}`),
                    como_seguir: `Nada cambió. Mostrale esta lista al dueño: si cambia de versión, esas cosas quedan marcadas con su versión original (no se borran ni se reasignan). Si dice que sí, registrá su respuesta y repetí ${op}_version con confirmado: true y confirmacion: dueño:<id nuevo>.` };
            }
            const texto = `${op === "activar" ? "Activada" : "Aprobada"} la versión «${(r.versiones.find((v) => v.id === e.version_id) || {}).nombre || e.version_id}» del presupuesto desde Claude.`;
            await al.agregar(`${RC}/conversacion/mensajes`, { rol: "aviso", fecha: almacen.ahora(), texto: `🗂 ${texto}` });
            await anotarParaLaApp(al, e.cid, e.pid, e.conv, texto);
            return { ok: true, de_trabajo: r.de_trabajo, de_trabajo_nombre: r.de_trabajo_nombre, respaldo: r.respaldo, atadas_a_version_anterior: r.atadas_a_version_anterior,
                versiones: r.versiones.map((v) => ({ version_id: v.id, nombre: v.nombre, estado: v.estado, total: r2(v.total) })), sin_cambios: r.sin_cambios,
                aviso: "Si el dueño tiene el presupuesto abierto en la app, que lo recargue (Ctrl+Shift+R)." };
        },
    })),
    {
        def: Object.assign({}, defAgente("guardar_en_base"), { title: "Guardar en la base", inputSchema: conProyecto(defAgente("guardar_en_base").input_schema, true), description: defAgente("guardar_en_base").description + NOTA_ORIGEN }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        async correr(almacen, uid, e) { await proyecto(almacen, e, true); return correrDelAgente("guardar_en_base", almacen, uid, e, sinProyecto(e)); },
    },
    {
        def: Object.assign({}, defAgente("borrar_de_base"), { title: "Dar de baja en la base", inputSchema: conProyecto(defAgente("borrar_de_base").input_schema, true), description: defAgente("borrar_de_base").description + NOTA_ORIGEN }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        async correr(almacen, uid, e) { await proyecto(almacen, e, true); return correrDelAgente("borrar_de_base", almacen, uid, e, sinProyecto(e)); },
    },
    {
        def: (() => {
            const d = JSON.parse(JSON.stringify(defAgente("memoria")));
            d.input_schema.properties.accion.enum = ["anotar", "leer"];   // borrar: desde ⚙ en la app
            d.description += " Desde Claude solo anotar y leer; para borrar una nota, en la app (Agente IA → ⚙).";
            return Object.assign(d, { title: "Memoria y normas del taller" });
        })(),
        sinProyecto: true,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        async correr(almacen, uid, e) {
            if (e.accion === "borrar") falla("para borrar, en la app (Agente IA → ⚙)");
            return correrDelAgente("memoria", acotar(almacen, RUTAS.memoria()), uid, { cid: "claude", pid: "-" }, e);
        },
    },
    // ---------- sesión 6: prueba de imágenes en el resultado (no lee ni escribe la base, no llama a ninguna API)
    {
        def: {
            name: "prueba_imagen",
            title: "Prueba: ¿ves imágenes del conector?",
            description: "Solo para probar el conector: devuelve una imagen de prueba hecha en el servidor. Usala únicamente si el dueño pide probar las imágenes. Mirá la imagen y decile al dueño el número de 4 cifras que aparece y el color de cada esquina; el número NO está en el texto, así que si no ves la imagen, decilo tal cual. peso_kb (0–400) agrega una franja de ruido para probar imágenes más pesadas.",
            inputSchema: { type: "object", properties: { peso_kb: { type: "integer", minimum: 0, maximum: 400, description: "Opcional: KB de ruido extra (por defecto 0)." } } },
            annotations: { readOnlyHint: true },
        },
        async correr(almacen, uid, e) {
            const im = IMG.imagenDePrueba(e.peso_kb || 0);
            const b64 = im.buffer.toString("base64");
            console.log("[rubikMcp] prueba_imagen", JSON.stringify({ codigo: im.codigo, bytes: im.buffer.length, base64: b64.length, ancho: im.ancho, alto: im.alto }));
            return { __contenido: [
                { type: "text", text: `Imagen de prueba PNG ${im.ancho}×${im.alto} px, ${Math.round(im.buffer.length / 1024)} KB (${b64.length} caracteres en base64). El número no está en este texto: leelo de la imagen.` },
                { type: "image", data: b64, mimeType: "image/png" },
            ] };
        },
    },
];

// ---------- sesión 6: Requerimientos (lo que el dueño cargó en la app, sin IA) — functions/mcp/requerimientos.js
HERRAMIENTAS.push(...require("./requerimientos")({ falla, proyecto, acotar, RUTAS }));
// ---------- imágenes propias del dueño (renders de Blender): ítem y portada del proyecto — functions/mcp/imagenes-propias.js
HERRAMIENTAS.push(...require("./imagenes-propias")({ falla, proyecto, acotar, RUTAS }));
// ---------- impuestos, plazo de entrega y PDF del presupuesto (como la app) — functions/mcp/presupuesto-extra.js
HERRAMIENTAS.push(...require("./presupuesto-extra")({ falla, proyecto, acotar }));
// ---------- cobros y saldos (solo lectura, la fórmula de functions/proyectos/finanzas.js) — functions/mcp/cobros.js
HERRAMIENTAS.push(...require("./cobros")({ falla, acotar }));
// ---------- compras y gastos (la regla de functions/compras/api.js) — functions/mcp/compras.js
HERRAMIENTAS.push(...require("./compras")({ falla, acotar }));
// ---------- rendición de cuentas e informe final (functions/mcp/rendicion.js) y mover un proyecto de espacio (functions/mcp/espacios.js)
HERRAMIENTAS.push(...require("./rendicion")({ falla, acotar }));
// ---------- rendición de compras de un trabajador y su liquidación (functions/mcp/rendicion-trabajador.js)
HERRAMIENTAS.push(...require("./rendicion-trabajador")({ falla, acotar }));
HERRAMIENTAS.push(...require("./espacios")({ falla, acotar }));
// ---------- cronograma, orden de producción y consolidado (functions/mcp/produccion.js)
HERRAMIENTAS.push(...require("./produccion")({ falla, proyecto, acotar }));
// ---------- estado de cuenta de un contratista (functions/mcp/contratista.js)
HERRAMIENTAS.push(...require("./contratista")({ falla, acotar }));
// ---------- recuperar comprobantes de un chat de WhatsApp subido en la app (functions/mcp/recuperar.js)
HERRAMIENTAS.push(...require("./recuperar")({ falla, acotar }));
// ---------- operar los proyectos (licitaciones…): las mismas operaciones de servidor que las pantallas — functions/mcp/operaciones.js
HERRAMIENTAS.push(...require("./operaciones")({ falla, acotar }));
// ---------- para el contador: Excel RCV (SIAT) + PDF con las facturas escaneadas — functions/mcp/impuestos.js
HERRAMIENTAS.push(...require("./impuestos")({ falla, acotar }));

// normaliza: input_schema (formato del agente) → inputSchema (MCP)
HERRAMIENTAS.forEach((h) => {
    if (h.def.input_schema && !h.def.inputSchema) h.def.inputSchema = h.def.input_schema;
    delete h.def.input_schema;
    delete h.def.eager_input_streaming;
    if (h.annotations) h.def.annotations = h.annotations;
});

// Comprobante por referencia (bandeja de WhatsApp, functions/recuperar/bandeja.js): toda herramienta que recibe una foto
// acepta comprobante_ref (id del mensaje de WhatsApp o sha del archivo de la bandeja) en vez de mandar la foto entera.
// Así la foto nunca pasa por el modelo. El archivo queda marcado como usado y no se pega dos veces.
const CON_FOTO = new Set();
HERRAMIENTAS.forEach((h) => {
    const p = h.def.inputSchema && h.def.inputSchema.properties;
    if (!p || !p.foto) return;
    CON_FOTO.add(h.def.name);
    p.comprobante_ref = { type: "string", maxLength: 200, description: "En vez de foto: el comprobante de la bandeja de WhatsApp (id del mensaje o sha). El servidor busca el archivo y lo pega: NUNCA copies la foto en base64." };
    p.sin_comprobante = { type: "boolean", description: "true solo si el dueño dijo que este movimiento no tiene comprobante." };
    p.reusar_comprobante = { type: "boolean", description: "true solo si el dueño confirma que el MISMO comprobante va también acá (ya está pegado en otro movimiento)." };
});
const BAN = require("../recuperar/bandeja");
const RESULTADO_ID = (r) => (r && typeof r === "object" ? r.id || r.pago || r.gasto_id || (r.resultado && r.resultado.id) || null : null);

function definiciones() {
    return HERRAMIENTAS.map((h) => ({ name: h.def.name, title: h.def.title, description: h.def.description, inputSchema: h.def.inputSchema, annotations: h.def.annotations }));
}

/** Corre una herramienta: valida la entrada y nunca tira (los errores vuelven como isError, como pide MCP). */
async function llamar(almacen, uid, nombre, entrada) {
    const h = HERRAMIENTAS.find((x) => x.def.name === nombre);
    const txt = (t) => [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }];
    if (!h) return { content: txt(`No existe la herramienta ${nombre}.`), isError: true };
    let e = entrada && typeof entrada === "object" && !Array.isArray(entrada) ? entrada : {};
    let usoBandeja = null;
    if (CON_FOTO.has(nombre) && e.comprobante_ref) {
        if (e.foto) return { content: txt("Pasá foto o comprobante_ref, no los dos."), isError: true };
        try {
            const alB = acotar(almacen, BAN.RUTAS);
            const c = await BAN.resolver(alB, e.comprobante_ref);
            if (c.aplicado && e.reusar_comprobante !== true) {
                const d = c.aplicado.destino || c.aplicado;
                return { content: txt(`Ese comprobante ya está pegado en otro movimiento (${JSON.stringify(d).slice(0, 300)}). Si de verdad va también acá, el dueño lo confirma y repetís con reusar_comprobante: true.`), isError: true };
            }
            e = Object.assign({}, e, { foto: { datos_base64: c.buf.toString("base64"), mime: c.mime } });
            usoBandeja = { alB, sha: c.sha };
        } catch (err) { return { content: txt(`Error: ${err.message}`), isError: true }; }
    }
    if (e.comprobante_ref !== undefined || e.sin_comprobante !== undefined || e.reusar_comprobante !== undefined) {
        e = Object.assign({}, e); delete e.comprobante_ref; delete e.sin_comprobante; delete e.reusar_comprobante;
    }
    const errores = AG.validar(h.def.inputSchema, e);
    if (errores.length) return { content: txt({ entrada_invalida: errores.slice(0, 10) }), isError: true };
    try {
        const r = await h.correr(almacen, uid, e);
        if (usoBandeja && (!e.operacion || e.operacion === "registrar_pago")) {
            const base = { via: nombre, operacion: e.operacion || undefined, cid: e.cid || undefined, pid: e.pid || undefined, lid: e.lid || undefined,
                id: RESULTADO_ID(r) || e.id || undefined, worker_id: e.worker_id || undefined };
            await BAN.marcarUsado(usoBandeja.alB, usoBandeja.sha, JSON.parse(JSON.stringify(base))).catch((err) => console.warn("[rubikMcp] bandeja: no se marcó usado", err.message));
        }
        // Bloques MCP ya armados (texto + imagen): salen tal cual. Solo los usan las herramientas de imágenes.
        if (r && Array.isArray(r.__contenido)) return { content: r.__contenido };
        let t = JSON.stringify(r);
        if (t.length > 120000) t = t.slice(0, 120000) + "…[recortado: pedí menos datos]";
        return { content: txt(t) };
    } catch (err) {
        if (!(err instanceof ErrorHerramienta)) console.warn("[rubikMcp]", nombre, String(err.message).slice(0, 200));
        return { content: txt(`Error: ${err.message}`), isError: true };
    }
}

module.exports = { HERRAMIENTAS, definiciones, llamar, RUTAS };
