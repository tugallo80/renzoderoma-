/**
 * Licitaciones (docs/sesiones/08-operaciones-kay.md) — una sola lógica en el servidor para lo que hoy hacían
 * licitaciones.html, Tesorería y Compras desde el navegador. La usan la app (/api/licitaciones) y Kay/Claude (conector).
 *
 * Una licitación vive en /proyectos/{cid}/{pid}/licitaciones/{lid} y su copia para el trabajador en
 * /personal/{wid}/solicitudes/{lid} (las dos se escriben juntas). Cada cambio deja historial en
 * /proyectos/{cid}/{pid}/historial_operaciones (antes → después, quién, motivo) y es idempotente.
 *
 * Operaciones (todas con {cid, pid, idempotencia}; las que cambian algo, también {lid}):
 *   listar               {texto?}                       → licitaciones con contrato, pagado, extras y saldo
 *   guardar              {lid?, licitacion}             → crear/editar desde la pantalla (alcance completo)
 *   crear                {worker_id | trabajador, alcance: [{item?, descripcion?, cant?, und?, monto}], tipo?, estado?, periodo?}
 *                        → arma la licitación con ítems del presupuesto o tareas libres y la guarda como la pantalla (Kay, Claude)
 *   trabajadores         {texto?}                       → personas y proveedores de la base (worker_id, nombre, tipo); avisa si
 *                                                         el nombre está solo en Proveedores (base_datos), que no sirve para licitar
 *   registrar_trabajador {nombre, tipo, especialidad?, telefono?, actualizar?} → alta en Personal (como base_datos.html), sin sueldo
 *   editar_trabajador    {worker_id | trabajador, propietario?, nombre?, tipo?, especialidad?, telefono?, empresa?, nit?, email?,
 *                        direccion?, nota?} → edita la ficha de Personal (la clave no cambia; sin sueldo); "" borra un dato
 *   ver                  {lid}                          → tareas (ítems) con su clave y extras
 *   agregar_items        {lid, alcance}  · cambiar_item {lid, tarea, monto, cant?, descripcion?} · quitar_item {lid, tarea, motivo}
 *                        → el contrato se ajusta por DIFERENCIA (respeta un precio negociado) · anular_extra {lid, extra, motivo}
 *   cambiar_monto        {lid, monto, motivo?}          aprobada → precio_final; si no, precio_propuesto
 *   cambiar_contratista  {lid, worker_id}
 *   aprobar              {lid, precio_final?}           → estado aprobado (+ responsable en los ítems del presupuesto)
 *   contra_oferta        {lid, precio}
 *   terminar             {lid}
 *   registrar_pago       {lid, monto, fecha?, concepto?, tipo?: pago|adelanto|descuento_compra|descuento_rendicion, foto?, pagado_con?, nro?}
 *                        nro = número de transacción o comprobante: si ya hay un pago con ese nro, no se repite (devuelve ese)
 *   completar_pago       {lid, pago, nro?, tipo?, pagado_con?, concepto?} → corrige los datos de un pago (no el monto), con historial
 *   adjuntar_comprobante_pago {lid, pago | nro, foto, reemplazar?} → la foto del QR o recibo de un pago ya cargado
 *   anular_pago          {lid, pago, motivo}
 * La licitación es SOLO la mano de obra (contrato, anticipos y pagos de trabajo, extras). La plata para compras va en la
 * rendición (functions/rendiciones) y las dos se cruzan en la liquidación (functions/rendiciones/liquidacion.js).
 *   agregar_extra        {lid, monto, descripcion, fecha?}
 *   anular               {lid, motivo}                  → la quita (de la obra y del trabajador); la copia queda en el historial
 * Versiones del presupuesto (public/js/versiones.js): solo se licitan ítems de la VERSIÓN DE TRABAJO (la aprobada; si no hay,
 * la activa). Una licitación nueva guarda version_id y version_nombre (solo si el presupuesto tiene versiones: en los viejos,
 * sin versiones, nada cambia). Las licitaciones viejas sin version_id quedan igual.
 * gasto_total NO se toca: las licitaciones nunca se le sumaban (el dashboard las cuenta aparte), así que anular ya no
 * le resta (antes lo hacía y dejaba el gasto del proyecto por debajo del real).
 */
const crypto = require("crypto");
const C = require("../operaciones/comun");
const Versiones = require("../agente/compartido/versiones.js");
const { falla, r2, texto, numero, fecha, id } = C;

const APROBADAS = ["aprobado", "adjudicado", "terminado"];
const ESTADOS = ["pendiente", "espera_cotizacion", "enviado", "revisado", "contra_oferta", "aprobado", "adjudicado", "terminado", "rechazado", "anulada", "eliminado"];
const TIPOS_PAGO = ["pago", "adelanto", "descuento_compra", "descuento_rendicion"];
/** Número de transacción o comprobante, para no cargar dos veces el mismo pago (solo letras y números). */
const nroDe = (x) => String(x == null ? "" : x).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 40) || null;
const MEDIOS = ["transferencia", "qr", "efectivo", "caja_chica", "otro"];

const RUTAS = [
    /^proyectos\/[^/]+\/[^/]+\/(nombre|licitaciones|historial_operaciones)(\/|$)/,
    /^proyectos\/[^/]+\/[^/]+\/presupuesto\/items\/\d+\/(prod_resp|print_resp)$/,
    /^proyectos\/[^/]+$/,          // listar en todos los proyectos (buscar a un trabajador)
    /^clientes$/,
    /^personal\/[^/]+\/(nombre|solicitudes)(\/|$)/,
    /^personal$/,                                                    // buscar trabajador/proveedor por nombre (solo id, nombre y tipo salen)
    /^personal\/[^/]+(\/(tipo|especialidad|telefono|sueldo|creado_por|creado|actualizado_por|propietario|empresa|nit|email|direccion|nota))?$/,                                             // registrar_trabajador (alta, como base_datos.html)
    /^base_datos\/proveedores$/,                                     // avisar si alguien está como proveedor y no en Personal
    /^proyectos\/[^/]+\/[^/]+\/presupuesto\/items(\/\d+)?$/,          // alcance desde los ítems del presupuesto (crear)
    /^proyectos\/[^/]+\/[^/]+\/presupuesto\/versiones$/,              // versión de trabajo (solo se licitan sus ítems)
    /^operaciones_idem(\/|$)/,
];
const ARCHIVOS = [/^comprobantes\/[^/]+\/[^/]+\/[^/]+\/[A-Za-z0-9_-]+\.(jpg|png|webp|pdf)$/];

const base = (b) => `proyectos/${b.cid}/${b.pid}/licitaciones`;
const contrato = (l) => r2(Number(l.precio_final || l.precio_propuesto) || 0);
const sumar = (o, campo = "monto") => r2(Object.values(o || {}).reduce((s, x) => s + (Number(x && x[campo]) || 0), 0));

function resumen(lid, l) {
    const extras = sumar(l.extras), pagado = sumar(l.pagos);
    return {
        lid, trabajador: l.worker_name || l.worker_id || null, worker_id: l.worker_id || null, estado: l.estado || null,
        tipo: l.is_supervision ? "supervision" : l.is_grafico ? "grafico" : l.lic_mode === "llave_en_mano" ? "llave_en_mano" : "mano_de_obra",
        precio_propuesto: r2(l.precio_propuesto), precio_final: l.precio_final != null ? r2(l.precio_final) : null,
        contrato: contrato(l), extras, pagado, saldo: r2(contrato(l) + extras - pagado), periodo: l.periodo || null,
        tareas: Object.keys(l.tareas || {}).length,
        version_id: l.version_id || null, version_nombre: l.version_nombre || null,
    };
}

/** Ítems del presupuesto + versión de trabajo. con_versiones = false en presupuestos viejos (V1 virtual: todo igual que antes). */
async function presupuesto(almacen, b) {
    const raiz = `proyectos/${b.cid}/${b.pid}/presupuesto`;
    const [items, versiones] = await Promise.all([almacen.leer(`${raiz}/items`), almacen.leer(`${raiz}/versiones`)]);
    const lista = Versiones.comoLista(items);
    const t = Versiones.enTrabajo({ items: lista, versiones });
    const conVersiones = !!(versiones && typeof versiones === "object" && Object.keys(versiones).length);
    return { items: items || {}, lista, versiones: versiones || null, t, con_versiones: conVersiones,
        esDeTrabajo: (idx) => t.vids[idx] === t.vid,
        etiqueta: conVersiones && t.version ? Versiones.etiqueta(t.version) : null };
}
/** El ítem idx tiene que ser de la versión de trabajo (mensaje claro si es de otra). */
function exigirTrabajo(pres, idx, txt) {
    if (pres.esDeTrabajo(idx)) return;
    const vid = pres.t.vids[idx];
    const suya = vid ? Versiones.buscar(pres.versiones, vid, pres.lista) : null;
    falla(`El ítem ${txt} es de otra versión del presupuesto (${suya ? Versiones.etiqueta(suya) : vid || "?"}): solo se licitan ítems de la versión de trabajo${pres.etiqueta ? ` (${pres.etiqueta})` : ""}. Usá ver_presupuesto para ver sus índices.`, 409);
}

async function proyecto(almacen, b) {
    id(b.cid, "Cliente"); id(b.pid, "Proyecto");
    const nombre = await almacen.leer(`proyectos/${b.cid}/${b.pid}/nombre`);
    if (nombre == null) falla("No existe el proyecto.", 404);
    return String(nombre);
}
async function cargar(almacen, b) {
    id(b.lid, "Licitación");
    const l = await almacen.leer(`${base(b)}/${b.lid}`);
    if (!l) falla("No existe la licitación.", 404);
    return l;
}
/** Copia del trabajador: se actualiza solo si existe (algunas, como las internas viejas, no la tienen). */
async function espejo(almacen, wid, lid) {
    if (!wid || !C.ID.test(String(wid))) return null;
    return (await almacen.leer(`personal/${wid}/solicitudes/${lid}`)) ? `personal/${wid}/solicitudes/${lid}` : null;
}
function poner(m, rutas, campos) {
    rutas.filter(Boolean).forEach((r) => Object.keys(campos).forEach((k) => { m[`${r}/${k}`] = campos[k] === undefined ? null : campos[k]; }));
}

/** Responsable en los ítems del presupuesto que toca la licitación (lo que hacía la pantalla al aprobar). */
async function marcarResponsable(almacen, b, l, m) {
    const nombre = l.worker_name;
    if (!nombre) return;
    const campo = l.is_grafico ? "print_resp" : "prod_resp";
    const idxs = [...new Set(Object.values(l.tareas || {}).map((t) => t && t.originIdx).filter((i) => Number.isInteger(Number(i)) && i !== null && i !== ""))].map(Number);
    for (const i of idxs) {
        const ruta = `proyectos/${b.cid}/${b.pid}/presupuesto/items/${i}/${campo}`;
        const actual = String((await almacen.leer(ruta)) || "");
        if (!actual.split(/,\s*/).includes(nombre)) m[ruta] = actual ? `${actual}, ${nombre}` : nombre;
    }
}

async function aplicar(almacen, b, quien, op, l, campos, extra = {}) {
    const m = {};
    const ruta = `${base(b)}/${b.lid}`;
    poner(m, [ruta, await espejo(almacen, l.worker_id, b.lid)], campos);
    const antes = {}; Object.keys(campos).forEach((k) => { antes[k] = l[k] === undefined ? null : l[k]; });
    const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op, antes, despues: campos, motivo: extra.motivo, quien });
    m[hk] = hv;
    if (extra.responsable) await marcarResponsable(almacen, b, Object.assign({}, l, campos), m);
    await almacen.actualizarVarios(m);
    return { ok: true, lid: b.lid, op, licitacion: resumen(b.lid, Object.assign({}, l, campos)) };
}

// ------------------------------------------------------------------ operaciones
const OPS = {
    async listar(almacen, b) {
        const q = texto(b.texto, 60).toLowerCase();
        const coincide = (l) => !q || String(l.worker_name || "").toLowerCase().includes(q);
        if (b.cid && b.pid) {
            const nombre = await proyecto(almacen, b);
            const ls = (await almacen.leer(base(b))) || {};
            return { proyecto: nombre, licitaciones: Object.keys(ls).filter((k) => ls[k] && coincide(ls[k])).map((k) => resumen(k, ls[k])) };
        }
        if (!q) falla("Sin proyecto, pasá texto (nombre del trabajador) para buscar en todos.");
        const clientes = (await almacen.leer("clientes")) || {};
        const res = [];
        for (const cid of Object.keys(clientes)) {
            const ps = (await almacen.leer(`proyectos/${cid}`).catch(() => null)) || {};
            Object.keys(ps).forEach((pid) => Object.entries((ps[pid] && ps[pid].licitaciones) || {}).forEach(([k, l]) => {
                if (l && coincide(l)) res.push(Object.assign({ cid, pid, proyecto: ps[pid].nombre || pid }, resumen(k, l)));
            }));
        }
        return { licitaciones: res.slice(0, 50) };
    },

    async guardar(almacen, b, quien) {
        const nombreP = await proyecto(almacen, b);
        const p = b.licitacion && typeof b.licitacion === "object" ? b.licitacion : falla("Falta la licitación.");
        const wid = id(p.worker_id, "Trabajador");
        const wNombre = await almacen.leer(`personal/${wid}/nombre`);
        if (wNombre == null) falla("No existe el trabajador.", 404);
        const lid = b.lid ? id(b.lid, "Licitación") : almacen.nuevaClave();
        const vieja = b.lid ? await almacen.leer(`${base(b)}/${lid}`) : null;
        if (b.lid && !vieja) falla("No existe la licitación.", 404);
        if (p.estado != null && !ESTADOS.includes(p.estado)) falla("Estado inválido.");
        const tareas = p.tareas && typeof p.tareas === "object" ? p.tareas : {};
        if (JSON.stringify(tareas).length > 400000) falla("La licitación tiene demasiadas tareas.");
        // versiones: las tareas NUEVAS que apuntan al presupuesto tienen que ser de la versión de trabajo; una licitación nueva
        // queda atada a esa versión (version_id/version_nombre). Presupuestos sin versiones y licitaciones viejas: como antes.
        const pres = await presupuesto(almacen, b);
        const versionCampos = {};
        if (pres.con_versiones) {
            Object.entries(tareas).forEach(([k, t]) => {
                if (vieja && vieja.tareas && vieja.tareas[k]) return;
                const i = t && t.originIdx;
                if (i == null || i === "" || !Number.isInteger(Number(i))) return;
                exigirTrabajo(pres, Number(i), `${i} (${String(t.task_name || t.desc || k).slice(0, 60)})`);
            });
            if (!vieja) { versionCampos.version_id = pres.t.vid; versionCampos.version_nombre = pres.etiqueta; }
        }
        const nueva = Object.assign({}, vieja || {}, JSON.parse(JSON.stringify(p)), {
            id: lid, cid: b.cid, pid: b.pid, pName: p.pName || nombreP, worker_id: wid, worker_name: String(wNombre).slice(0, 120),
            precio_propuesto: r2(p.precio_propuesto), tareas,
        }, versionCampos);
        // lo que la pantalla no puede pisar: pagos, extras e historial se conservan
        if (vieja) { nueva.pagos = vieja.pagos || null; nueva.extras = vieja.extras || null; }
        if (!vieja && !nueva.fecha_envio) nueva.fecha_envio = new Date(almacen.ahora()).toISOString();
        const m = {};
        m[`${base(b)}/${lid}`] = nueva;
        m[`personal/${wid}/solicitudes/${lid}`] = nueva;
        if (vieja && vieja.worker_id && vieja.worker_id !== wid && C.ID.test(String(vieja.worker_id))) m[`personal/${vieja.worker_id}/solicitudes/${lid}`] = null;
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: lid, op: vieja ? "editar" : "crear",
            antes: vieja ? { contrato: contrato(vieja), estado: vieja.estado, trabajador: vieja.worker_name, tareas: Object.keys(vieja.tareas || {}).length } : null,
            despues: { contrato: contrato(nueva), estado: nueva.estado, trabajador: nueva.worker_name, tareas: Object.keys(tareas).length }, quien });
        m[hk] = hv;
        if (APROBADAS.includes(nueva.estado)) await marcarResponsable(almacen, b, nueva, m);
        await almacen.actualizarVarios(m);
        return { ok: true, lid, op: vieja ? "editar" : "crear", licitacion: resumen(lid, nueva) };
    },

    async cambiar_monto(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const monto = numero(b.monto, "Monto");
        const campo = APROBADAS.includes(l.estado) ? "precio_final" : "precio_propuesto";
        return aplicar(almacen, b, quien, "cambiar_monto", l, { [campo]: monto, fecha_cambio_monto: almacen.ahora() }, { motivo: texto(b.motivo, 300) || null });
    },

    async cambiar_contratista(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const wid = id(b.worker_id, "Trabajador");
        if (wid === l.worker_id) return { ok: true, lid: b.lid, op: "cambiar_contratista", sin_cambios: true, licitacion: resumen(b.lid, l) };
        const nombre = await almacen.leer(`personal/${wid}/nombre`);
        if (nombre == null) falla("No existe el trabajador.", 404);
        const nueva = Object.assign({}, l, { worker_id: wid, worker_name: String(nombre).slice(0, 120) });
        const m = {};
        m[`${base(b)}/${b.lid}/worker_id`] = wid; m[`${base(b)}/${b.lid}/worker_name`] = nueva.worker_name;
        if (l.worker_id && C.ID.test(String(l.worker_id))) m[`personal/${l.worker_id}/solicitudes/${b.lid}`] = null;
        m[`personal/${wid}/solicitudes/${b.lid}`] = nueva;
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "cambiar_contratista",
            antes: { worker_id: l.worker_id, trabajador: l.worker_name }, despues: { worker_id: wid, trabajador: nueva.worker_name }, motivo: texto(b.motivo, 300) || null, quien });
        m[hk] = hv;
        if (APROBADAS.includes(l.estado)) await marcarResponsable(almacen, b, nueva, m);
        await almacen.actualizarVarios(m);
        return { ok: true, lid: b.lid, op: "cambiar_contratista", licitacion: resumen(b.lid, nueva) };
    },

    async aprobar(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        if (l.estado === "terminado") falla("La licitación ya está terminada.");
        const precio = b.precio_final == null || b.precio_final === "" ? numero(l.precio_propuesto, "Precio propuesto") : numero(b.precio_final, "Precio final");
        return aplicar(almacen, b, quien, "aprobar", l, { estado: "aprobado", precio_final: precio, fecha_aprobacion: almacen.ahora() }, { responsable: true });
    },

    async contra_oferta(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        if (APROBADAS.includes(l.estado)) falla("Ya está aprobada: para cambiar el monto usá cambiar_monto.");
        return aplicar(almacen, b, quien, "contra_oferta", l, { estado: "contra_oferta", precio_contra: numero(b.precio, "Contra oferta") });
    },

    async terminar(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        if (!APROBADAS.includes(l.estado)) falla("Solo se termina una licitación aprobada.");
        return aplicar(almacen, b, quien, "terminar", l, { estado: "terminado", fecha_terminado: almacen.ahora() });
    },

    async registrar_pago(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const monto = numero(b.monto, "Monto");
        const tipo = TIPOS_PAGO.includes(b.tipo) ? b.tipo : "pago";
        const medio = b.pagado_con && MEDIOS.includes(b.pagado_con.medio) ? b.pagado_con.medio : null;
        const f = fecha(b.fecha, "Fecha", almacen.ahora());
        const nro = nroDe(b.nro);
        if (nro) {
            const ya = Object.entries(l.pagos || {}).find(([, p]) => p && nroDe(p.nro) === nro);
            if (ya) return { ok: true, repetida: true, lid: b.lid, op: "registrar_pago", pago: ya[0], nota: `Ese pago (nro ${nro}) ya estaba cargado: no se repitió.`, licitacion: resumen(b.lid, l) };
        }
        const comp = C.leerComprobante(b.foto);
        const pk = almacen.nuevaClave();
        let comprobante = b.comprobante_url && /^https:\/\/firebasestorage\.googleapis\.com\//.test(String(b.comprobante_url)) ? String(b.comprobante_url) : null;
        if (comp) comprobante = await almacen.subirArchivo(`comprobantes/${b.cid}/${b.pid}/${b.lid}/${pk}.${comp.ext}`, comp.buf, comp.mime, { token: crypto.randomUUID() });
        const pago = { monto, fecha: f, concepto: texto(b.concepto, 200) || (tipo === "adelanto" ? "Adelanto" : "Pago"), tipo,
            comprobante: comprobante || null, pagado_con: medio ? { medio, persona: texto(b.pagado_con.persona, 80) || null } : null,
            wid: l.worker_id || null, nro, rendicion: b.rendicion && typeof b.rendicion === "object" ? JSON.parse(JSON.stringify(b.rendicion)) : null,
            registrado_por: quien, timestamp: almacen.ahora() };
        pago.nota = pago.concepto;   // Tesorería y Compras muestran 'nota'; Licitaciones, 'concepto'
        const m = {};
        m[`${base(b)}/${b.lid}/pagos/${pk}`] = pago;
        const esp = await espejo(almacen, l.worker_id, b.lid);
        if (esp) m[`${esp}/pagos/${pk}`] = pago;
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "registrar_pago", antes: { pagado: sumar(l.pagos) },
            despues: { pago: pk, monto, tipo, pagado: r2(sumar(l.pagos) + monto) }, motivo: pago.concepto, quien });
        m[hk] = hv;
        await almacen.actualizarVarios(m);
        const r = resumen(b.lid, Object.assign({}, l, { pagos: Object.assign({}, l.pagos, { [pk]: pago }) }));
        return { ok: true, lid: b.lid, op: "registrar_pago", pago: pk, comprobante: pago.comprobante, licitacion: r };
    },

    async completar_pago(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const pk = id(b.pago, "Pago");
        const pago = (l.pagos || {})[pk];
        if (!pago) falla("No existe ese pago.", 404);
        const nuevo = {};
        if (b.nro !== undefined) {
            nuevo.nro = nroDe(b.nro);
            const otro = nuevo.nro && Object.entries(l.pagos || {}).find(([k, p]) => k !== pk && p && nroDe(p.nro) === nuevo.nro);
            if (otro) falla(`El nro ${nuevo.nro} ya está en otro pago (${otro[0]}).`, 409);
        }
        if (b.tipo !== undefined) nuevo.tipo = TIPOS_PAGO.includes(b.tipo) ? b.tipo : falla(`Tipo inválido: ${TIPOS_PAGO.join(", ")}.`);
        if (b.pagado_con !== undefined) nuevo.pagado_con = b.pagado_con && MEDIOS.includes(b.pagado_con.medio) ? { medio: b.pagado_con.medio, persona: texto(b.pagado_con.persona, 80) || null } : falla("Medio inválido.");
        if (b.concepto !== undefined) { nuevo.concepto = texto(b.concepto, 200) || falla("El concepto no puede quedar vacío."); nuevo.nota = nuevo.concepto; }
        const cambios = Object.keys(nuevo).filter((k) => JSON.stringify(pago[k] == null ? null : pago[k]) !== JSON.stringify(nuevo[k]));
        if (!cambios.length) return { ok: true, lid: b.lid, op: "completar_pago", pago: pk, sin_cambios: true };
        const m = {};
        const esp = await espejo(almacen, l.worker_id, b.lid);
        [`${base(b)}/${b.lid}/pagos/${pk}`, esp ? `${esp}/pagos/${pk}` : null].filter(Boolean).forEach((r) => cambios.forEach((k) => { m[`${r}/${k}`] = nuevo[k]; }));
        const antes = {}; cambios.forEach((k) => { antes[k] = pago[k] == null ? null : pago[k]; });
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "completar_pago", antes: { pago: pk, ...antes },
            despues: { pago: pk, ...Object.fromEntries(cambios.map((k) => [k, nuevo[k]])) }, motivo: texto(b.motivo, 300) || null, quien });
        m[hk] = hv;
        await almacen.actualizarVarios(m);
        return { ok: true, lid: b.lid, op: "completar_pago", pago: pk, cambiado: cambios };
    },

    /** Pega la foto del comprobante a un pago ya cargado (no pisa una foto que ya tenga, salvo reemplazar: true). */
    async adjuntar_comprobante_pago(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        // el pago por su clave o por el nro de transacción (ej. el del QR)
        let pk = b.pago ? id(b.pago, "Pago") : null;
        if ((!pk || !(l.pagos || {})[pk]) && b.nro) {
            const nro = nroDe(b.nro);
            const ya = Object.entries(l.pagos || {}).find(([, p]) => p && nro && nroDe(p.nro) === nro);
            if (ya) pk = ya[0];
        }
        if (!pk) falla("Falta el pago (id) o su nro de transacción.");
        const pago = (l.pagos || {})[pk];
        if (!pago) falla("No existe ese pago.", 404);
        if (pago.comprobante && b.reemplazar !== true) falla("Ese pago ya tiene comprobante. Para cambiarlo, reemplazar: true.", 409);
        const comp = C.leerComprobante(b.foto) || falla("Falta la foto del comprobante.");
        const url = await almacen.subirArchivo(`comprobantes/${b.cid}/${b.pid}/${b.lid}/${pk}-${almacen.ahora().toString(36)}.${comp.ext}`, comp.buf, comp.mime, { token: crypto.randomUUID() });
        const m = {};
        const esp = await espejo(almacen, l.worker_id, b.lid);
        [`${base(b)}/${b.lid}/pagos/${pk}`, esp ? `${esp}/pagos/${pk}` : null].filter(Boolean).forEach((r) => { m[`${r}/comprobante`] = url; });
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "adjuntar_comprobante_pago",
            antes: { pago: pk, comprobante: pago.comprobante || null }, despues: { pago: pk, comprobante: url }, motivo: texto(b.motivo, 300) || null, quien });
        m[hk] = hv;
        await almacen.actualizarVarios(m);
        return { ok: true, lid: b.lid, op: "adjuntar_comprobante_pago", pago: pk, comprobante: url };
    },

    async anular_pago(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const pk = id(b.pago, "Pago");
        const pago = (l.pagos || {})[pk];
        if (!pago) falla("No existe ese pago.", 404);
        const motivo = texto(b.motivo, 300);
        if (!motivo) falla("Falta el motivo.");
        const m = {};
        m[`${base(b)}/${b.lid}/pagos/${pk}`] = null;
        const esp = await espejo(almacen, l.worker_id, b.lid);
        if (esp) m[`${esp}/pagos/${pk}`] = null;
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "anular_pago", antes: { pago: pk, ...pago }, despues: null, motivo, quien });
        m[hk] = hv;
        await almacen.actualizarVarios(m);
        const pagos = Object.assign({}, l.pagos); delete pagos[pk];
        return { ok: true, lid: b.lid, op: "anular_pago", licitacion: resumen(b.lid, Object.assign({}, l, { pagos })) };
    },

    async agregar_extra(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const monto = numero(b.monto, "Monto");
        const descripcion = texto(b.descripcion, 300);
        if (!descripcion) falla("Falta la descripción del extra.");
        const ek = almacen.nuevaClave();
        const extra = { descripcion, monto, fecha: fecha(b.fecha, "Fecha", almacen.ahora()), registrado_por: quien, timestamp: almacen.ahora() };
        const m = {};
        m[`${base(b)}/${b.lid}/extras/${ek}`] = extra;
        const esp = await espejo(almacen, l.worker_id, b.lid);
        if (esp) m[`${esp}/extras/${ek}`] = extra;
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "agregar_extra", antes: { extras: sumar(l.extras) }, despues: { extra: ek, monto, extras: r2(sumar(l.extras) + monto) }, motivo: descripcion, quien });
        m[hk] = hv;
        await almacen.actualizarVarios(m);
        return { ok: true, lid: b.lid, op: "agregar_extra", extra: ek, licitacion: resumen(b.lid, Object.assign({}, l, { extras: Object.assign({}, l.extras, { [ek]: extra }) })) };
    },

    async anular(almacen, b, quien) {
        await proyecto(almacen, b);
        const l = await cargar(almacen, b);
        const motivo = texto(b.motivo, 300);
        if (!motivo) falla("Falta el motivo de la anulación.");
        const m = {};
        m[`${base(b)}/${b.lid}`] = null;
        if (l.worker_id && C.ID.test(String(l.worker_id))) m[`personal/${l.worker_id}/solicitudes/${b.lid}`] = null;
        const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "anular", antes: l, despues: null, motivo, quien });
        m[hk] = hv;
        await almacen.actualizarVarios(m);
        return { ok: true, lid: b.lid, op: "anular", copia_en_historial: hk.split("/").pop(), anulada: resumen(b.lid, l) };
    },
};
const LECTURA = ["listar", "trabajadores", "ver"];
const TIPOS_LIC = ["mano_de_obra", "grafico", "llave_en_mano", "supervision"];
const sinAcentos = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

OPS.trabajadores = async function (almacen, b) {
    const q = sinAcentos(b.texto);
    const ps = (await almacen.leer("personal")) || {};
    const lista = Object.entries(ps).filter(([k, w]) => w && typeof w === "object" && typeof w.nombre === "string" && C.ID.test(k))
        .map(([k, w]) => ({ worker_id: k, nombre: w.nombre, tipo: w.tipo || w.rol || null, especialidad: w.especialidad || w.rubro || null, empresa: w.empresa || null, propietario: w.propietario || undefined }))
        .filter((w) => !q || sinAcentos([w.nombre, w.empresa, w.especialidad, w.propietario].filter(Boolean).join(" ")).includes(q));
    const r = { total: lista.length, trabajadores: lista.slice(0, 30) };
    if (q && !lista.length) {
        // ¿Está en Proveedores (base_datos/proveedores)? Ahí no sirve para licitar: tiene que estar en Personal.
        const pv = (await almacen.leer("base_datos/proveedores").catch(() => null)) || {};
        const enProv = Object.values(pv).filter((x) => x && typeof x === "object" && sinAcentos([x.nombre, x.categoria, x.contacto].filter(Boolean).join(" ")).includes(q))
            .map((x) => ({ nombre: x.nombre || null, categoria: x.categoria || null, telefono: x.telefono || null })).slice(0, 5);
        if (enProv.length) {
            r.en_proveedores = enProv;
            r.nota = "Está cargado en Proveedores (precios de materiales), no en Personal: para licitarle hay que darlo de alta en Personal (registrar_trabajador, con el sí del dueño).";
        }
    }
    return r;
};

const TIPOS_PERSONAL = ["interno", "supervisor", "externo", "empresa", "graficos"];
/** Alta en Personal como base_datos.html (la clave sale del nombre). Sin sueldo: eso se carga en la app. */
OPS.registrar_trabajador = async function (almacen, b, quien) {
    const nombre = texto(b.nombre, 80);
    if (!nombre) falla("Falta el nombre.");
    const tipo = TIPOS_PERSONAL.includes(b.tipo) ? b.tipo : falla(`Tipo inválido: ${TIPOS_PERSONAL.join(", ")} (graficos = imprenta, externo = contratista de mano de obra, empresa = taller).`);
    const wid = nombre.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s.#$\[\]\/]/g, "_");   // sin tildes: el código solo admite letras, números, _ y -
    if (!C.ID.test(wid)) falla("El nombre tiene caracteres que no se pueden usar como código (dejá solo letras, números y espacios).");
    const ruta = `personal/${wid}`;
    const existe = await almacen.leer(`${ruta}/nombre`);
    if (existe != null && b.actualizar !== true) falla(`Ya existe "${existe}" en Personal (worker_id ${wid}). Para cambiar sus datos, pasá actualizar: true.`, 409);
    const datos = { nombre, tipo, especialidad: texto(b.especialidad, 80) || "", telefono: String(b.telefono || "").replace(/[^\d+]/g, "").slice(0, 20) };
    const m = {};
    Object.keys(datos).forEach((k) => { m[`${ruta}/${k}`] = datos[k]; });
    if (existe == null) { m[`${ruta}/sueldo`] = null; m[`${ruta}/creado_por`] = quien; m[`${ruta}/creado`] = almacen.ahora(); }
    else m[`${ruta}/actualizado_por`] = { por: quien, fecha: almacen.ahora() };
    await almacen.actualizarVarios(m);
    return { ok: true, worker_id: wid, op: existe == null ? "alta" : "actualizado", trabajador: Object.assign({ worker_id: wid }, datos) };
};

/** Datos de la ficha de Personal que se pueden editar (además de nombre, tipo y teléfono), con su largo máximo. */
const CAMPOS_FICHA = { propietario: 120, especialidad: 80, empresa: 120, nit: 20, email: 120, direccion: 200, nota: 500 };
OPS.editar_trabajador = async function (almacen, b, quien) {
    let wid = b.worker_id ? String(b.worker_id) : null;
    if (!wid) {
        const t = texto(b.trabajador, 80) || falla("Falta worker_id o el nombre del trabajador (trabajador).");
        const r = await OPS.trabajadores(almacen, { texto: t });
        const exacto = r.trabajadores.filter((w) => sinAcentos(w.nombre) === sinAcentos(t));
        const cand = exacto.length === 1 ? exacto : r.trabajadores;
        if (cand.length !== 1) falla(cand.length ? `Hay ${cand.length} que coinciden con "${t}": ${cand.slice(0, 8).map((w) => `${w.nombre} (${w.worker_id})`).join(", ")}. Pasá worker_id.` : `No hay nadie en Personal que coincida con "${t}".`, cand.length ? 409 : 404);
        wid = cand[0].worker_id;
    }
    if (!C.ID.test(wid)) falla("worker_id inválido.");
    const ruta = `personal/${wid}`;
    const actual = await almacen.leer(ruta);
    if (!actual || typeof actual !== "object" || typeof actual.nombre !== "string") falla(`No existe ${wid} en Personal.`, 404);
    const nuevo = {};
    if (b.nombre !== undefined) { const n = texto(b.nombre, 80); if (!n) falla("El nombre no puede quedar vacío."); nuevo.nombre = n; }
    if (b.tipo !== undefined) nuevo.tipo = TIPOS_PERSONAL.includes(b.tipo) ? b.tipo : falla(`Tipo inválido: ${TIPOS_PERSONAL.join(", ")}.`);
    if (b.telefono !== undefined) nuevo.telefono = String(b.telefono || "").replace(/[^\d+]/g, "").slice(0, 20);
    Object.keys(CAMPOS_FICHA).forEach((k) => { if (b[k] !== undefined) nuevo[k] = texto(b[k], CAMPOS_FICHA[k]) || null; });
    if (!Object.keys(nuevo).length) falla("No hay datos para cambiar.");
    // "" o null borran el dato (el teléfono y la especialidad quedan en "", como los guarda la pantalla)
    const guardado = (k, v) => (v == null || v === "" ? (k === "telefono" || k === "especialidad" ? "" : null) : v);
    const igual = (x, y) => (x == null || x === "" ? null : x) === (y == null || y === "" ? null : y);
    const cambios = Object.keys(nuevo).filter((k) => !igual(actual[k], nuevo[k]));
    if (!cambios.length) return { ok: true, worker_id: wid, sin_cambios: true, ficha: fichaDe(wid, actual) };
    const antes = {}; cambios.forEach((k) => { antes[k] = actual[k] == null ? null : actual[k]; });
    const m = {};
    cambios.forEach((k) => { m[`${ruta}/${k}`] = guardado(k, nuevo[k]); });
    m[`${ruta}/actualizado_por`] = { por: quien, fecha: almacen.ahora(), cambios, antes };
    await almacen.actualizarVarios(m);
    const despues = Object.assign({}, actual); cambios.forEach((k) => { despues[k] = m[`${ruta}/${k}`]; });
    return { ok: true, worker_id: wid, cambiado: cambios, antes, ficha: fichaDe(wid, despues) };
};
function fichaDe(wid, w) {
    const f = { worker_id: wid, nombre: w.nombre, tipo: w.tipo || null, telefono: w.telefono || null };
    Object.keys(CAMPOS_FICHA).forEach((k) => { if (w[k] != null && w[k] !== "") f[k] = w[k]; });
    return f;
}

/** Crear una licitación desde Kay/Claude: alcance simple → mismas tareas que arma licitaciones.html → guardar. */
/** Un renglón del alcance → [clave, tarea] con la forma que arma licitaciones.html (ítem del presupuesto o renglón libre). */
function tareaDe(a, n, pres, claveLibre) {
    const items = pres.items;
    if (!a || typeof a !== "object") falla(`Renglón ${n + 1} inválido.`);
    const monto = numero(a.monto, `Monto del renglón ${n + 1}`);
    if (a.item != null && a.item !== "") {
        const idx = Number(a.item);
        const it = Number.isInteger(idx) ? items[idx] : null;
        if (!it || it.type === "chapter") falla(`El ítem ${a.item} no existe en el presupuesto (usá ver_presupuesto para ver los índices).`, 404);
        exigirTrabajo(pres, idx, a.item);
        const cant = a.cant != null ? numero(a.cant, `Cantidad del renglón ${n + 1}`) : Number(it.cant) || 1;
        return [`m_${idx}`, { parent_desc: "ÍTEM PRINCIPAL", task_name: texto(a.descripcion, 200) || it.desc, desc: texto(a.descripcion, 200) || it.desc, cant, und: texto(a.und, 20) || it.und || "und",
            pu: r2(monto / (cant || 1)), subtotal: monto, feat: texto(a.detalle, 1500) || it.feat || "", mats: "", measures: it.measures || [], img: it.img || null, cortes: it.cortes || [], op_images: it.op_images || [],
            originIdx: idx, originType: "main", fecha_entrega: it.prod_entrega || it.print_entrega || it.gantt_end || "Sin fecha" }];
    }
    const desc = texto(a.descripcion, 200) || falla(`Renglón ${n + 1}: falta la descripción (o el ítem del presupuesto).`);
    const cant = a.cant != null ? numero(a.cant, `Cantidad del renglón ${n + 1}`) : 1;
    return [claveLibre, { parent_desc: "ALCANCE", task_name: desc, desc, cant, und: texto(a.und, 20) || "glb", pu: r2(monto / (cant || 1)), subtotal: monto,
        feat: texto(a.detalle, 1500) || "", mats: "", measures: [], img: null, cortes: [], op_images: [], originIdx: null, originType: "libre", fecha_entrega: "Sin fecha" }];
}

/** Detalle de una licitación: sus tareas (ítems) y extras, con las claves para cambiarlos. */
OPS.ver = async function (almacen, b) {
    const nombre = await proyecto(almacen, b);
    const l = await cargar(almacen, b);
    return { proyecto: nombre, licitacion: resumen(b.lid, l),
        tareas: Object.entries(l.tareas || {}).filter(([, t]) => t && typeof t === "object").map(([k, t]) => ({ tarea: k, nombre: t.task_name || t.desc || "", cant: r2(t.cant), und: t.und || "",
            pu: r2(t.pu), subtotal: r2(t.subtotal), item: t.originIdx != null ? Number(t.originIdx) : null, detalle: t.feat || "" })),
        extras: Object.entries(l.extras || {}).filter(([, x]) => x && typeof x === "object").map(([k, x]) => ({ extra: k, descripcion: x.descripcion || "", monto: r2(x.monto), fecha: x.fecha || null })),
        pagos: pagosDe(l) };
};
/** Pagos de una licitación (para ver y para la liquidación): clave, fecha, monto, tipo, concepto, medio, nro, comprobante. */
function pagosDe(l) {
    return Object.entries(l.pagos || {}).filter(([, p]) => p && typeof p === "object")
        .map(([k, p]) => ({ pago: k, fecha: p.fecha || null, monto: r2(p.monto), tipo: p.tipo || "pago", concepto: p.concepto || p.nota || null,
            medio: (p.pagado_con && p.pagado_con.medio) || null, nro: p.nro || null, comprobante: p.comprobante || null, rendicion: p.rendicion || undefined }))
        .sort((a, z) => String(a.fecha || "").localeCompare(String(z.fecha || "")));
}

/** Cambia las tareas de una licitación y ajusta el contrato POR DIFERENCIA (si había un precio negociado distinto de la suma, se respeta). */
async function cambiarTareas(almacen, b, quien, l, op, cambios, motivo) {
    const campo = APROBADAS.includes(l.estado) ? "precio_final" : "precio_propuesto";
    const antes = contrato(l);
    const delta = r2(cambios.reduce((s, c) => s + (c.nueva ? c.nueva.subtotal : 0) - (c.vieja ? r2(c.vieja.subtotal) : 0), 0));
    const despues = r2(antes + delta);
    if (despues < 0) falla("El contrato quedaría en negativo.");
    const m = {};
    const rutas = [`${base(b)}/${b.lid}`, await espejo(almacen, l.worker_id, b.lid)].filter(Boolean);
    rutas.forEach((r) => {
        cambios.forEach((c) => { m[`${r}/tareas/${c.clave}`] = c.nueva || null; });
        m[`${r}/${campo}`] = despues;
        if (campo === "precio_final" && l.precio_propuesto != null) m[`${r}/precio_propuesto`] = r2(Number(l.precio_propuesto || 0) + delta);
    });
    const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op,
        antes: { contrato: antes, tareas: cambios.map((c) => c.vieja ? { tarea: c.clave, nombre: c.vieja.task_name, subtotal: r2(c.vieja.subtotal) } : { tarea: c.clave, nueva: true }) },
        despues: { contrato: despues, tareas: cambios.map((c) => c.nueva ? { tarea: c.clave, nombre: c.nueva.task_name, subtotal: c.nueva.subtotal } : { tarea: c.clave, quitada: true }) }, motivo, quien });
    m[hk] = hv;
    const nueva = Object.assign({}, l, { [campo]: despues, tareas: Object.assign({}, l.tareas) });
    cambios.forEach((c) => { if (c.nueva) nueva.tareas[c.clave] = c.nueva; else delete nueva.tareas[c.clave]; });
    if (APROBADAS.includes(l.estado)) await marcarResponsable(almacen, b, nueva, m);
    await almacen.actualizarVarios(m);
    return { ok: true, lid: b.lid, op, contrato_antes: antes, contrato: despues, licitacion: resumen(b.lid, nueva) };
}

OPS.agregar_items = async function (almacen, b, quien) {
    await proyecto(almacen, b);
    const l = await cargar(almacen, b);
    const alcance = Array.isArray(b.alcance) && b.alcance.length ? b.alcance : falla("Falta el alcance: [{item?, descripcion?, detalle?, cant?, und?, monto}].");
    if (alcance.length > 30) falla("Máximo 30 renglones por vez.");
    const pres = await presupuesto(almacen, b);
    const cambios = alcance.map((a, n) => {
        const [k, t] = tareaDe(a, n, pres, `libre_${almacen.nuevaClave()}`);
        if (l.tareas && l.tareas[k]) falla(`El ítem ${a.item} ya está en la licitación (tarea ${k}): para cambiar su precio usá cambiar_item.`, 409);
        return { clave: k, vieja: null, nueva: t };
    });
    if (new Set(cambios.map((c) => c.clave)).size !== cambios.length) falla("Hay un ítem repetido en el alcance.");
    return cambiarTareas(almacen, b, quien, l, "agregar_items", cambios, texto(b.motivo, 300) || null);
};

OPS.cambiar_item = async function (almacen, b, quien) {
    await proyecto(almacen, b);
    const l = await cargar(almacen, b);
    const clave = String(b.tarea || "");
    const vieja = clave && l.tareas ? l.tareas[clave] : null;
    if (!vieja) falla("No existe esa tarea en la licitación (usá la operación ver para las claves).", 404);
    const monto = numero(b.monto, "Monto");
    const cant = b.cant != null ? numero(b.cant, "Cantidad") : Number(vieja.cant) || 1;
    const nueva = Object.assign({}, vieja, { subtotal: monto, cant, pu: r2(monto / (cant || 1)) });
    if (b.descripcion) { nueva.task_name = texto(b.descripcion, 200); nueva.desc = nueva.task_name; }
    if (b.detalle != null) nueva.feat = texto(b.detalle, 1500) || "";   // descripción larga: la ficha del ítem en el PDF
    if (b.item != null && b.item !== "") {   // vincular un trabajo suelto a un ítem del presupuesto: el PDF muestra la ficha de ese ítem
        const idx = Number(b.item);
        const pres = await presupuesto(almacen, b);
        const it = Number.isInteger(idx) ? pres.items[idx] : null;
        if (!it || it.type === "chapter") falla(`El ítem ${b.item} no existe en el presupuesto (usá ver_presupuesto).`, 404);
        exigirTrabajo(pres, idx, b.item);
        Object.assign(nueva, { originIdx: idx, fecha_entrega: it.prod_entrega || it.print_entrega || it.gantt_end || nueva.fecha_entrega || "Sin fecha" });
    }
    return cambiarTareas(almacen, b, quien, l, "cambiar_item", [{ clave, vieja, nueva }], texto(b.motivo, 300) || null);
};

OPS.quitar_item = async function (almacen, b, quien) {
    await proyecto(almacen, b);
    const l = await cargar(almacen, b);
    const clave = String(b.tarea || "");
    const vieja = clave && l.tareas ? l.tareas[clave] : null;
    if (!vieja) falla("No existe esa tarea en la licitación.", 404);
    if (Object.keys(l.tareas || {}).length <= 1) falla("Es la única tarea: para dar de baja la licitación usá anular.");
    const motivo = texto(b.motivo, 300) || falla("Falta el motivo.");
    return cambiarTareas(almacen, b, quien, l, "quitar_item", [{ clave, vieja, nueva: null }], motivo);
};

OPS.anular_extra = async function (almacen, b, quien) {
    await proyecto(almacen, b);
    const l = await cargar(almacen, b);
    const ek = String(b.extra || "");
    const x = ek && l.extras ? l.extras[ek] : null;
    if (!x) falla("No existe ese extra (usá la operación ver).", 404);
    const motivo = texto(b.motivo, 300) || falla("Falta el motivo.");
    const m = { [`${base(b)}/${b.lid}/extras/${ek}`]: null };
    const esp = await espejo(almacen, l.worker_id, b.lid);
    if (esp) m[`${esp}/extras/${ek}`] = null;
    const [hk, hv] = C.entradaHistorial(almacen, b.cid, b.pid, { area: "licitaciones", ref: b.lid, op: "anular_extra", antes: x, despues: null, motivo, quien });
    m[hk] = hv;
    await almacen.actualizarVarios(m);
    const extras = Object.assign({}, l.extras); delete extras[ek];
    return { ok: true, lid: b.lid, op: "anular_extra", licitacion: resumen(b.lid, Object.assign({}, l, { extras })) };
};

OPS.crear = async function (almacen, b, quien) {
    await proyecto(almacen, b);
    let wid = b.worker_id ? id(b.worker_id, "Trabajador") : null;
    if (!wid) {
        if (!texto(b.trabajador, 80)) falla("Falta el trabajador o proveedor (worker_id o trabajador).");
        const r = await OPS.trabajadores(almacen, { texto: b.trabajador });
        if (r.total === 0) falla(`No hay nadie en la base que coincida con "${texto(b.trabajador, 80)}".`, 404);
        if (r.total > 1) falla(`Hay ${r.total} en la base que coinciden con "${texto(b.trabajador, 80)}": ${r.trabajadores.slice(0, 6).map((w) => `${w.nombre} (${w.worker_id})`).join(", ")}. Pasá worker_id.`, 409);
        wid = r.trabajadores[0].worker_id;
    }
    const tipo = b.tipo ? (TIPOS_LIC.includes(b.tipo) ? b.tipo : falla("Tipo inválido (mano_de_obra, grafico, llave_en_mano, supervision).")) : "mano_de_obra";
    const estado = b.estado ? (["enviado", "aprobado"].includes(b.estado) ? b.estado : falla("Estado inicial: enviado (propuesta) o aprobado (adjudicación directa).")) : "enviado";
    const alcance = Array.isArray(b.alcance) ? b.alcance : falla("Falta el alcance: [{item?, descripcion?, detalle?, cant?, und?, monto}].");
    if (!alcance.length || alcance.length > 60) falla("El alcance tiene que tener entre 1 y 60 renglones.");
    const pres = await presupuesto(almacen, b);
    const tareas = {};
    let total = 0;
    alcance.forEach((a, n) => {
        const [k, t] = tareaDe(a, n, pres, `libre_${n}`);
        tareas[k] = t; total += t.subtotal;
    });
    const licitacion = {
        worker_id: wid, tareas, estado, precio_propuesto: r2(total),
        is_grafico: tipo === "grafico", is_supervision: tipo === "supervision", is_internal_assignment: false,
        is_llave_en_mano: tipo === "llave_en_mano", lic_mode: tipo === "llave_en_mano" ? "llave_en_mano" : "mo",
        periodo: /^\d{4}-\d{2}$/.test(String(b.periodo || "")) ? b.periodo : C.hoyBolivia(almacen.ahora()).slice(0, 7),
        nota: texto(b.nota, 500) || null,
    };
    if (estado === "aprobado") { licitacion.precio_final = r2(total); licitacion.fecha_aprobacion = almacen.ahora(); }
    const r = await OPS.guardar(almacen, { cid: b.cid, pid: b.pid, licitacion }, quien);
    return Object.assign(r, { op: "crear" });
};

async function atender(almacen, cuerpo, quienCrudo) {
    const b = cuerpo && typeof cuerpo === "object" && !Array.isArray(cuerpo) ? cuerpo : {};
    return C.responder("licitacionesApi", async () => {
        const op = OPS[b.accion];
        if (!op || !Object.prototype.hasOwnProperty.call(OPS, b.accion)) falla("Acción desconocida.");
        if (LECTURA.includes(b.accion)) return op(almacen, b);
        const quien = C.limpiarQuien(quienCrudo);
        return C.unaVez(almacen, b.idempotencia, () => op(almacen, b, quien));
    });
}

module.exports = { atender, RUTAS, ARCHIVOS, OPS, LECTURA, APROBADAS, resumen, pagosDe, nroDe, TIPOS_PAGO };
