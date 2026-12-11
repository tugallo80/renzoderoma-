/**
 * VERSIONES del presupuesto — una sola lógica para la app (/api/proyectos, accion "versiones") y el conector "Rubik".
 * El modelo y las reglas están en public/js/versiones.js (copia en functions/agente/compartido/versiones.js).
 *
 * versiones {cid, pid, op, …}:
 *   ver                                   → versiones con estado y total, versión de trabajo
 *   migrar                                → crea la V1 (activa) si el presupuesto no tiene versiones (no toca ítems)
 *   duplicar  {desde?, nombre, nota?, seleccion?} → copia capítulos, ítems, APU, características e imágenes con ids nuevos
 *                                           al FINAL de items (no se mueve nada) en una versión nueva "borrador".
 *                                           seleccion: [n o id] de los ítems a copiar (y sus capítulos); [] = versión vacía.
 *                                           Sin seleccion, copia todo (compatibilidad).
 *   renombrar {version_id, nombre?, nota?}
 *   archivar / desarchivar {version_id}   → ocultar / volver a borrador (nunca se borra). La que suma no se archiva.
 *   activar   {version_id}                → la que suma (si no hay aprobada)
 *   aprobar   {version_id, confirmado?}   → aprobada + archiva las demás. Si hay licitaciones, compras o producción
 *                                           hechas sobre la versión de trabajo anterior, sin confirmado: true devuelve
 *                                           { requiere_confirmacion, ataduras } y no cambia nada. Con confirmado, lo atado
 *                                           queda MARCADO con su versión original (no se borra ni se reasigna).
 *   ataduras  {version_id?}               → lo hecho sobre esa versión (por defecto la de trabajo)
 * Todo lo que cambia: respaldo previo en /respaldos_agente/{día} + historial_operaciones; idempotente (idempotencia).
 * Después de activar/aprobar se recalcula proyectos/{cid}/{pid}/presupuesto_total (como calcGlobal de presupuesto.html).
 */
const C = require("../operaciones/comun");
const V = require("../agente/compartido/versiones.js");

const RUTAS = [
    /^proyectos\/[^/]+\/[^/]+\/(nombre|presupuesto_total|historial_operaciones)(\/|$)/,
    /^proyectos\/[^/]+\/[^/]+\/presupuesto(\/(items|versiones|impuestos|descuento_pct|descuento)(\/|$)|$)/,
    /^proyectos\/[^/]+\/[^/]+\/(licitaciones|historial_compras|gantt)(\/|$)/,
    /^respaldos_agente\/\d{4}-\d{2}-\d{2}(\/|$)/,
    /^operaciones_idem(\/|$)/,
];

const OPS_LECTURA = ["ver", "ataduras"];
const OPS = ["ver", "migrar", "crear", "duplicar", "renombrar", "archivar", "desarchivar", "activar", "aprobar", "ataduras"];

async function leerPres(almacen, cid, pid) {
    const base = `proyectos/${cid}/${pid}`;
    const nombre = await almacen.leer(`${base}/nombre`);
    if (nombre == null) C.falla("No existe el proyecto.", 404);
    const pres = (await almacen.leer(`${base}/presupuesto`)) || {};
    return { base, nombre, pres, items: V.comoLista(pres.items), versiones: pres.versiones || {} };
}

function vista(p) {
    const r = V.resumen({ items: p.items, versiones: p.versiones });
    const dt = V.buscar(p.versiones, r.de_trabajo, p.items);
    return { proyecto: p.nombre, de_trabajo: r.de_trabajo, de_trabajo_nombre: dt ? V.etiqueta(dt) : null, aprobada: !!(dt && dt.estado === "aprobada"),
        versiones: r.versiones, sin_versiones: !Object.keys(p.versiones).length || undefined };
}

/** El total del proyecto como lo calcula presupuesto.html (calcGlobal): subtotal − % descuento, + 16 % si hay impuestos. */
function totalProyecto(pres, items, vid) {
    const sub = V.total(items, vid);
    const pct = Number(pres.descuento_pct) || 0;
    const desc = Math.round(sub * pct / 100 * 100) / 100;
    const base = sub - desc;
    return pres.impuestos ? base + base * 0.13 + base * 0.03 : base;
}

/** Lo hecho sobre la versión vid: licitaciones, compras y producción que apuntan a sus ítems (por índice o id). */
async function ataduras(almacen, base, items, versiones, vid) {
    const vids = V.vids(items);
    const deVid = (n) => vids[n] === vid;
    const idsVid = new Set(items.map((x, n) => (x && x.id && deVid(n) ? x.id : null)).filter(Boolean));
    const refAVid = (ref) => {
        if (ref == null || ref === "") return false;
        if (idsVid.has(String(ref))) return true;
        const n = Number(ref);
        return Number.isInteger(n) && n >= 0 && deVid(n);
    };
    const out = [];
    // Licitaciones: version_id propio, o tareas/alcance que apuntan a ítems (item, item_idx, idx, n, item_id)
    const lics = (await almacen.leer(`${base}/licitaciones`)) || {};
    Object.keys(lics).forEach((lid) => {
        const l = lics[lid];
        if (!l || typeof l !== "object" || ["anulada", "eliminado", "rechazado"].includes(l.estado)) return;
        let atada = l.version_id ? l.version_id === vid : false;
        if (!l.version_id) {
            const tareas = Object.values(l.tareas || {});
            atada = tareas.some((t) => t && typeof t === "object" && [t.originIdx, t.item, t.item_idx, t.item_id].some(refAVid));
        }
        if (atada) out.push({ tipo: "licitación", ruta: `${base}/licitaciones/${lid}`, ref: lid, nombre: l.worker_name || l.trabajador_nombre || l.titulo || lid, estado: l.estado || null, version_id: l.version_id || null });
    });
    // Compras registradas del proyecto (no apuntan a un ítem): las que llevan version_id, por su versión; las viejas sin
    // version_id se hicieron cuando la versión de trabajo era ésta (antes no había otra)
    const esDeTrabajo = vid === V.deTrabajo(versiones, items);
    const compras = (await almacen.leer(`${base}/historial_compras`)) || {};
    Object.keys(compras).forEach((k) => {
        const c = compras[k];
        if (!c || typeof c !== "object" || c.anulada) return;
        const atada = c.version_id ? c.version_id === vid : esDeTrabajo;
        if (atada) out.push({ tipo: "compra", ruta: `${base}/historial_compras/${k}`, ref: k, nombre: c.proveedor || c.desc || c.descripcion || c.concepto || k, version_id: c.version_id || null });
    });
    // Cronograma: tareas por índice del ítem (gantt/items/{n})
    const gantt = (await almacen.leer(`${base}/gantt/items`)) || {};
    Object.keys(gantt).forEach((k) => {
        const n = Number(k);
        if (Number.isInteger(n) && deVid(n) && gantt[k]) out.push({ tipo: "cronograma", ruta: `${base}/gantt/items/${k}`, ref: n, nombre: (items[n] && items[n].desc) || `ítem ${n}`, version_id: vid, item: true });
    });
    // Producción: ítems con responsable o estado de producción (o impresión) asignado
    items.forEach((x, n) => {
        if (!x || x.type === "chapter" || !deVid(n)) return;
        if (x.prod_resp || x.print_resp || x.prod_status || x.print_status || x.prod_entrega || x.print_entrega || x.compras_requeridas) out.push({ tipo: "producción", ruta: `${base}/presupuesto/items/${n}`, ref: n, nombre: x.desc || `ítem ${n}`, version_id: vid, item: true });
    });
    return out;
}

/**
 * Lo atado a ÍTEMS puntuales (posiciones ns): licitaciones cuyas tareas apuntan a ellos (por posición o id), cronograma
 * (gantt/items/{n}) y producción / compras requeridas cargadas en el ítem. Para no borrar algo que ya se está usando.
 */
async function atadurasItems(almacen, base, items, ns) {
    const set = new Set(ns.map(Number));
    const ids = new Set(ns.map((n) => items[n] && items[n].id).filter(Boolean).map(String));
    const apunta = (ref) => ref != null && ref !== "" && (ids.has(String(ref)) || (Number.isInteger(Number(ref)) && set.has(Number(ref))));
    const out = [];
    const lics = (await almacen.leer(`${base}/licitaciones`)) || {};
    Object.keys(lics).forEach((lid) => {
        const l = lics[lid];
        if (!l || typeof l !== "object" || ["anulada", "eliminado", "rechazado"].includes(l.estado)) return;
        Object.values(l.tareas || {}).forEach((t) => {
            if (!t || typeof t !== "object") return;
            const ref = [t.originIdx, t.item, t.item_idx, t.item_id].find(apunta);
            if (ref == null) return;
            const n = ids.has(String(ref)) ? items.findIndex((x) => x && x.id === String(ref)) : Number(ref);
            out.push({ tipo: "licitación", n, ref: lid, nombre: l.worker_name || l.trabajador_nombre || l.titulo || lid, estado: l.estado || null });
        });
    });
    const gantt = (await almacen.leer(`${base}/gantt/items`)) || {};
    Object.keys(gantt).forEach((k) => { if (set.has(Number(k)) && gantt[k]) out.push({ tipo: "cronograma", n: Number(k), ref: k }); });
    ns.forEach((n) => {
        const x = items[n];
        if (!x) return;
        if (x.prod_resp || x.print_resp || x.prod_status || x.print_status || x.prod_entrega || x.print_entrega) out.push({ tipo: "producción", n });
        if (x.compras_requeridas) out.push({ tipo: "compras", n });
    });
    // una línea por ítem y tipo
    const vistos = new Set();
    return out.filter((a) => { const k = `${a.tipo}|${a.n}|${a.ref || ""}`; if (vistos.has(k)) return false; vistos.add(k); return true; })
        .map((a) => Object.assign(a, { desc: (items[a.n] && items[a.n].desc) || `ítem ${a.n}` }));
}

/**
 * Qué se borra al eliminar los ítems ns: esos ítems y los capítulos que quedan sin ningún ítem. Se borra dejando el
 * HUECO (null) en su posición: nada se corre, así las licitaciones y el cronograma (que apuntan por posición) siguen bien.
 */
function planEliminar(items, ns) {
    const borrar = new Set(ns.map(Number));
    const vids = V.vids(items);
    const capitulos = [];
    items.forEach((x, i) => {
        if (!x || x.type !== "chapter") return;
        let j = i + 1, tenia = false, queda = false;
        for (; j < items.length; j++) {
            const y = items[j];
            if (!y || vids[j] !== vids[i]) continue;   // huecos y filas de otra versión no cortan ni cuentan
            if (y.type === "chapter") break;
            tenia = true;
            if (!borrar.has(j)) queda = true;
        }
        if (tenia && !queda) capitulos.push(i);
    });
    return { items: [...borrar].sort((a, b) => a - b), capitulos };
}

async function respaldo(almacen, base, p, motivo, quien) {
    const dia = C.hoyBolivia(almacen.ahora());
    const k = await almacen.agregar(`respaldos_agente/${dia}`, { ruta: `${base}/presupuesto`, antes: JSON.stringify(p.pres.items || null),
        versiones_antes: JSON.stringify(p.pres.versiones || null), motivo, fecha: almacen.ahora(), uid: (quien && quien.uid) || null });
    return `respaldos_agente/${dia}/${k}`;
}

async function operar(almacen, b, quien) {
    const cid = C.id(b.cid, "Cliente"), pid = C.id(b.pid, "Proyecto");
    const op = String(b.op || "ver");
    if (!OPS.includes(op)) C.falla(`op inválida: ${OPS.join(", ")}.`);
    if (OPS_LECTURA.includes(op)) {
        const p = await leerPres(almacen, cid, pid);
        if (op === "ver") return vista(p);
        const vid = b.version_id ? C.id(b.version_id, "Versión") : V.deTrabajo(p.versiones, p.items);
        return { version_id: vid, ataduras: await ataduras(almacen, p.base, p.items, p.versiones, vid) };
    }
    const clave = op === "migrar" ? `versiones-migrar-${cid}-${pid}` : b.idempotencia;
    return C.unaVez(almacen, clave, async () => {
        const p = await leerPres(almacen, cid, pid);
        const ahora = almacen.ahora();
        const m = {};
        const vs = V.conEstados(p.versiones, p.items);   // incluye la V1 virtual si hace falta
        const migrar = !Object.keys(p.versiones).length;
        const hist = (opH, antes, despues, motivo) => { const [k, v] = C.entradaHistorial(almacen, cid, pid, { area: "presupuesto", op: opH, antes, despues, motivo, quien }); m[k] = v; };
        const vid = op === "migrar" || op === "duplicar" || op === "crear" ? null : C.id(b.version_id, "Versión");
        if (vid && !vs[vid]) C.falla(`No existe la versión ${vid}.`, 404);
        let resp = { ok: true, op };

        if (op === "migrar") {
            if (!migrar) return Object.assign(vista(p), { ok: true, op, sin_cambios: true });
            resp.respaldo = await respaldo(almacen, p.base, p, "versiones: migración a V1", quien);
            vs.v1 = Object.assign({}, vs.v1, { fecha: ahora });
            m[`${p.base}/presupuesto/versiones`] = vs;
            hist("versiones_migrar", null, { versiones: ["v1"] }, "El presupuesto pasa a tener versiones (V1 – Original).");
        } else if (op === "duplicar") {
            const desde = b.desde ? C.id(b.desde, "Versión") : V.deTrabajo(p.versiones, p.items);
            if (!vs[desde]) C.falla(`No existe la versión ${desde}.`, 404);
            const nombre = C.texto(b.nombre, 80) || C.falla("Falta el nombre de la versión nueva (ej. \"V2 – Ajuste cliente\").");
            const nuevo = V.nuevoId(vs);
            let filas = V.duplicarFilas(p.items, desde, nuevo, () => almacen.nuevaClave());
            let orig = V.filas(p.items, desde);
            // seleccion: solo esos ítems (por posición n o id) y los capítulos donde están (o los capítulos elegidos)
            if (Array.isArray(b.seleccion)) {
                if (b.seleccion.length > 2000) C.falla("Demasiados ítems en la selección.");
                const pide = new Set(b.seleccion.map((x) => String(x)));
                const elegida = (o) => pide.has(String(o.n)) || (o.item && o.item.id && pide.has(String(o.item.id)));
                const noEsta = [...pide].filter((r) => !orig.some((o) => String(o.n) === r || (o.item && o.item.id && String(o.item.id) === r)));
                if (noEsta.length) C.falla(`No están en la versión ${vs[desde].nombre}: ${noEsta.slice(0, 10).join(", ")}.`);
                const quedan = orig.map(() => false);
                let cap = -1;
                orig.forEach((o, k) => {
                    if (o.item && o.item.type === "chapter") { cap = k; if (elegida(o)) quedan[k] = true; return; }
                    if (elegida(o)) { quedan[k] = true; if (cap >= 0) quedan[cap] = true; }
                });
                filas = filas.filter((_, k) => quedan[k]);
                orig = orig.filter((_, k) => quedan[k]);
            }
            // mapa_ids {id viejo: id nuevo}: nueva_version del conector reusa los ids del borrador copiado, así
            // aplicar_al_presupuesto actualiza en su lugar las filas de la versión nueva (y no las duplica)
            const mapa = b.mapa_ids && typeof b.mapa_ids === "object" ? b.mapa_ids : {};
            filas.forEach((f, k) => {
                const o = orig[k] && orig[k].item, nuevoId = o && o.id ? mapa[o.id] : null;
                if (!nuevoId || !/^[A-Za-z0-9_-]{1,64}$/.test(String(nuevoId))) return;
                f.id = String(nuevoId);
                if (b.conv && f.agente) f.agente.conv = C.texto(b.conv, 80);
            });
            if (!filas.length && !Array.isArray(b.seleccion)) C.falla(`La versión ${vs[desde].nombre} no tiene capítulos ni ítems para copiar.`);
            resp.respaldo = await respaldo(almacen, p.base, p, `versiones: duplicar ${desde} → ${nuevo}`, quien);
            filas.forEach((f, k) => { m[`${p.base}/presupuesto/items/${p.items.length + k}`] = f; });
            vs[nuevo] = { nombre, fecha: ahora, estado: "borrador", copia_de: desde };
            if (b.nota) vs[nuevo].nota = C.texto(b.nota, 300);
            if (b.conv) vs[nuevo].conv = C.texto(b.conv, 80);
            m[`${p.base}/presupuesto/versiones`] = vs;
            hist("versiones_duplicar", { desde }, { version_id: nuevo, nombre, filas: filas.length }, b.nota || null);
            Object.assign(resp, { version_id: nuevo, nombre, copiadas: filas.length, desde });
        } else if (op === "crear") {
            // versión vacía (borrador): para cotizar de cero una alternativa
            const nombre = C.texto(b.nombre, 80) || C.falla("Falta el nombre de la versión nueva (ej. \"V2 – Ajuste cliente\").");
            const nuevo = V.nuevoId(vs);
            if (migrar) resp.respaldo = await respaldo(almacen, p.base, p, `versiones: crear ${nuevo}`, quien);
            vs[nuevo] = { nombre, fecha: ahora, estado: "borrador" };
            if (b.nota) vs[nuevo].nota = C.texto(b.nota, 300);
            if (b.conv) vs[nuevo].conv = C.texto(b.conv, 80);
            m[`${p.base}/presupuesto/versiones`] = vs;
            hist("versiones_crear", null, { version_id: nuevo, nombre }, b.nota || null);
            Object.assign(resp, { version_id: nuevo, nombre, copiadas: 0 });
        } else if (op === "renombrar") {
            const antes = { nombre: vs[vid].nombre, nota: vs[vid].nota || null };
            if (b.nombre != null) vs[vid].nombre = C.texto(b.nombre, 80) || C.falla("El nombre no puede quedar vacío.");
            if (b.nota != null) { const n = C.texto(b.nota, 300); if (n) vs[vid].nota = n; else delete vs[vid].nota; }
            m[`${p.base}/presupuesto/versiones`] = vs;
            hist("versiones_renombrar", antes, { nombre: vs[vid].nombre, nota: vs[vid].nota || null }, null);
        } else if (op === "archivar" || op === "desarchivar") {
            const e = vs[vid].estado;
            if (op === "archivar" && (e === "activa" || e === "aprobada")) C.falla(`${vs[vid].nombre} es la versión que suma: activá o aprobá otra antes de archivarla.`);
            if (op === "desarchivar" && e !== "archivada") return Object.assign(vista(p), { ok: true, op, sin_cambios: true });
            vs[vid].estado = op === "archivar" ? "archivada" : "borrador";
            m[`${p.base}/presupuesto/versiones`] = vs;
            hist(`versiones_${op}`, { version_id: vid, estado: e }, { estado: vs[vid].estado }, b.motivo || null);
        } else {
            // activar / aprobar: cambian la versión que suma (y la de trabajo de todo el proyecto)
            const antesVid = V.deTrabajo(p.versiones, p.items);
            let nuevos;
            try { nuevos = op === "activar" ? V.activar(vs, vid, p.items) : V.aprobar(vs, vid, p.items, ahora); }
            catch (e) { C.falla(e.message, 409); }
            // activar o aprobar otra versión cambia la de trabajo: lo hecho sobre la anterior se avisa y queda marcado
            if (antesVid !== vid) {
                const at = await ataduras(almacen, p.base, p.items, vs, antesVid);
                if (at.length && b.confirmado !== true) {
                    // no se guarda como "listo": el pedido se repite con confirmado: true
                    const e = new Error("requiere_confirmacion"); e.ataduras = at; e.antes = antesVid; throw e;
                }
                const nombreViejo = vs[antesVid] ? vs[antesVid].nombre : antesVid;
                at.filter((a) => !a.item && !a.version_id).forEach((a) => {
                    m[`${a.ruta}/version_id`] = antesVid; m[`${a.ruta}/version_nombre`] = nombreViejo;
                });
                resp.atadas_a_version_anterior = at.length ? at.map((a) => `${a.tipo}: ${a.nombre}`) : undefined;
            }
            resp.respaldo = await respaldo(almacen, p.base, p, `versiones: ${op} ${vid}`, quien);
            m[`${p.base}/presupuesto/versiones`] = nuevos;
            m[`${p.base}/presupuesto_total`] = totalProyecto(p.pres, p.items, vid);
            hist(`versiones_${op}`, { de_trabajo: antesVid }, { de_trabajo: vid, nombre: nuevos[vid].nombre }, b.motivo || null);
        }
        await almacen.actualizarVarios(JSON.parse(JSON.stringify(m)));
        const p2 = await leerPres(almacen, cid, pid);
        return Object.assign(resp, vista(p2));
    }).catch((e) => {
        if (e && e.message === "requiere_confirmacion") {
            return { ok: false, requiere_confirmacion: true, version_anterior: e.antes, ataduras: e.ataduras,
                aviso: `Hay ${e.ataduras.length} cosa(s) hechas sobre la versión de trabajo actual (licitaciones, compras o producción). Si aprobás la otra, quedan marcadas con su versión original: no se borran ni se reasignan. Para seguir, repetí con confirmado: true.` };
        }
        throw e;
    });
}

module.exports = { operar, ataduras, atadurasItems, planEliminar, totalProyecto, RUTAS, OPS };
