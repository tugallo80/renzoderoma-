/**
 * Pasar UN proyecto de un cliente a otro (ej. un proyecto que Kay creó en un cliente suelto "PEPSI" → cliente STRATIVA con
 * subcliente PEPSI). El pid no cambia: el proyecto entero (versiones, compras, pagos, cobros, licitaciones, cronograma,
 * adjuntos, conversaciones…) se copia a proyectos/{destino}/{pid} y se borra de proyectos/{origen}/{pid}, en UNA escritura
 * atómica, y se reescribe el cid en todo lo que apunta al proyecto desde afuera (inventario abajo). Antes, respaldo
 * completo en Storage (respaldos/mover_cliente/…). Idempotente: si ya está en el destino, no hace nada. El cliente
 * origen queda (aunque quede vacío): no se borra.
 *
 * Fuera de proyectos/{cid}/{pid} guardan el cid (y se reescriben):
 *   compras/{id}/proyecto/cid · base_propuestas/{k}/cid · cobros/{id}/cid (si el cobro es solo de este proyecto; si
 *   reparte entre varios proyectos del cliente, NO se mueve: bloquea) · ingresos/{fid}/cid ·
 *   caja_chica/{wid}/{depositos|devoluciones|gastos}/{k}/cid · rendicion_links/{h}/cid · avisos_kay/{k}/datos/cid ·
 *   personal/{wid}/solicitudes/{lid}/cid · requerimientos/{id}/cid y cliente/cid · recuperar/{lote}/archivos/{sha}
 *   (propuesta y aplicado.destino) · agente_costos/{mes}/{cid}_{pid} (clave y campos) · agente_memoria/{notas|normas}/{k}/proyecto ·
 *   notificaciones/clientes/{cid}/{k} (se pasan al cliente destino) · requerimientos_asistidos/{cid}/{pid} · gantt/{cid}/{pid} (viejo).
 * Dentro del proyecto: licitaciones/{lid}/cid. Quedan como historial (no se tocan): respaldos_agente, base_datos/historial_cambios,
 * notificaciones/hub, feed_actividad. Los ARCHIVOS de Storage no se mueven: sus enlaces siguen andando desde la ruta vieja.
 */
const ESP = require("../sociedad/espacio");
const SUB = require("./subcliente");

const ID = /^[A-Za-z0-9_-]{1,64}$/;
class ErrorPedido extends Error { constructor(m, s) { super(m); this.status = s || 400; } }
const falla = (m, s) => { throw new ErrorPedido(m, s); };
const filas = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, v]) => v && typeof v === "object");

const RUTAS = [
    /^clientes\/[^/]+$/, /^proyectos\/[^/]+$/, /^proyectos\/[^/]+\/[^/]+$/,
    /^compras$/, /^compras\/[^/]+\/proyecto\/cid$/,
    /^base_propuestas$/, /^base_propuestas\/[^/]+\/cid$/,
    /^cobros$/, /^cobros\/[^/]+\/cid$/,
    /^ingresos$/, /^ingresos\/[^/]+\/cid$/,
    /^caja_chica$/, /^caja_chica\/[^/]+\/(depositos|devoluciones|gastos)\/[^/]+\/cid$/,
    /^rendicion_links$/, /^rendicion_links\/[^/]+\/cid$/,
    /^avisos_kay$/, /^avisos_kay\/[^/]+\/datos\/cid$/,
    /^personal$/, /^personal\/[^/]+\/solicitudes\/[^/]+\/cid$/,
    /^requerimientos$/, /^requerimientos\/[^/]+\/(cid|cliente\/cid)$/,
    /^recuperar$/, /^recuperar\/[^/]+\/archivos\/[^/]+\/(propuesta|aplicado\/destino)\/cid$/,
    /^agente_costos$/, /^agente_costos\/[^/]+\/[^/]+$/,
    /^agente_memoria\/(notas|normas)$/, /^agente_memoria\/(notas|normas)\/[^/]+\/proyecto$/,
    /^notificaciones\/clientes\/[^/]+$/, /^notificaciones\/clientes\/[^/]+\/[^/]+$/,
    /^requerimientos_asistidos\/[^/]+\/[^/]+$/, /^gantt\/[^/]+\/[^/]+$/,
];

async function moverProyectoCliente(almacen, b, quien) {
    const origen = String(b.cid_origen || ""), destino = String(b.cid_destino || ""), pid = String(b.pid || "");
    if (!ID.test(origen) || !ID.test(destino) || !ID.test(pid)) falla("cid_origen, pid y cid_destino son obligatorios.");
    if (origen === destino) falla("El cliente destino es el mismo que el origen (para cambiar solo el subcliente, usá la app o crear_proyecto).");
    const leer = (r) => almacen.leer(r).catch(() => null);
    const [cliO, cliD, pO, pD, psD] = await Promise.all([leer(`clientes/${origen}`), leer(`clientes/${destino}`),
        leer(`proyectos/${origen}/${pid}`), leer(`proyectos/${destino}/${pid}`), leer(`proyectos/${destino}`)]);
    if (!cliD) falla(`No existe el cliente destino ${destino}.`, 404);
    if (!pO) {
        if (pD) return { ok: true, sin_cambios: true, aviso: `El proyecto ${pD.nombre || pid} ya está en ${cliD.nombre || destino}.`, cid: destino, pid };
        falla(`No existe el proyecto ${pid} en el cliente ${origen}.`, 404);
    }
    if (pD) falla(`Ya hay un proyecto ${pid} en el cliente destino: no lo piso.`, 409);
    if (typeof pO.nombre !== "string") falla("Ese proyecto no tiene nombre: revisalo en la app.");

    // ---- el proyecto en el destino
    const espacio = ESP.espacioDe(pO, cliO);   // el que tenía (ej. sociedad), aunque el cliente destino sea de otro espacio
    const nuevo = JSON.parse(JSON.stringify(pO));
    nuevo.espacio = espacio;
    nuevo.orden = Object.keys(psD || {}).length;
    const sub = b.subcliente !== undefined ? SUB.limpiarSubcliente(b.subcliente, psD) : SUB.limpiarSubcliente(SUB.subclienteDe(pO), psD);
    if (sub) nuevo.subcliente = sub; else delete nuevo.subcliente;
    Object.values(nuevo.licitaciones && typeof nuevo.licitaciones === "object" ? nuevo.licitaciones : {}).forEach((l) => { if (l && typeof l === "object" && l.cid === origen) l.cid = destino; });
    nuevo.cliente_cambiado = { fecha: almacen.ahora(), de: origen, de_nombre: (cliO && cliO.nombre) || origen, a: destino, por: quien.nombre || quien.uid || "dueño", motivo: String(b.motivo || "").slice(0, 300) || null };

    // ---- lo de afuera
    const m = {}, cambios = {}, bloqueos = [];
    const anotar = (que, r, v) => { m[r] = v; cambios[que] = (cambios[que] || 0) + 1; };
    const es = (x) => x && x.cid === origen && x.pid === pid;
    const [compras, props, cobros, ingresos, caja, links, avisos, personal, reqs, recup, costos, notas, normas, notifCli, asistidos, gantt] = await Promise.all([
        "compras", "base_propuestas", "cobros", "ingresos", "caja_chica", "rendicion_links", "avisos_kay", "personal", "requerimientos", "recuperar",
        "agente_costos", "agente_memoria/notas", "agente_memoria/normas", `notificaciones/clientes/${origen}`, `requerimientos_asistidos/${origen}/${pid}`, `gantt/${origen}/${pid}`].map(leer));
    filas(compras).forEach(([k, c]) => { if (es(c.proyecto)) anotar("compras", `compras/${k}/proyecto/cid`, destino); });
    filas(props).forEach(([k, x]) => { if (es(x)) anotar("propuestas_base", `base_propuestas/${k}/cid`, destino); });
    filas(cobros).forEach(([k, c]) => {
        if (c.cid !== origen) return;
        const pids = [...new Set(filas(c.aplicaciones).map(([, a]) => a.pid).concat(Array.isArray(c.aplicaciones) ? c.aplicaciones.filter(Boolean).map((a) => a.pid) : []))].filter(Boolean);
        if (!pids.includes(pid)) return;
        if (pids.some((x) => x !== pid)) bloqueos.push(`el cobro ${k} (Bs ${c.monto || "?"}) reparte entre este proyecto y otros del cliente (${pids.filter((x) => x !== pid).join(", ")}): separalo o anulalo y volvé a registrarlo antes de mover`);
        else anotar("cobros", `cobros/${k}/cid`, destino);
    });
    filas(ingresos).forEach(([k, x]) => { if (es(x)) anotar("facturas_venta", `ingresos/${k}/cid`, destino); });
    filas(caja).forEach(([w, c]) => ["depositos", "devoluciones", "gastos"].forEach((t) => filas(c[t]).forEach(([k, x]) => { if (es(x)) anotar("caja_chica", `caja_chica/${w}/${t}/${k}/cid`, destino); })));
    filas(links).forEach(([k, x]) => { if (es(x)) anotar("links_rendicion", `rendicion_links/${k}/cid`, destino); });
    filas(avisos).forEach(([k, x]) => { if (es(x.datos)) anotar("avisos_kay", `avisos_kay/${k}/datos/cid`, destino); });
    filas(personal).forEach(([w, t]) => filas(t.solicitudes).forEach(([lid, s]) => { if (es(s)) anotar("licitaciones_del_trabajador", `personal/${w}/solicitudes/${lid}/cid`, destino); }));
    filas(reqs).forEach(([k, r]) => {
        if (!(r.pid === pid && (r.cid === origen || (r.cliente && r.cliente.cid === origen)))) return;
        if (r.cid === origen) anotar("requerimientos", `requerimientos/${k}/cid`, destino);
        if (r.cliente && r.cliente.cid === origen) m[`requerimientos/${k}/cliente/cid`] = destino;
    });
    filas(recup).forEach(([lote, l]) => filas(l.archivos).forEach(([sha, a]) => {
        if (es(a.propuesta)) anotar("recuperados", `recuperar/${lote}/archivos/${sha}/propuesta/cid`, destino);
        if (a.aplicado && es(a.aplicado.destino)) anotar("recuperados", `recuperar/${lote}/archivos/${sha}/aplicado/destino/cid`, destino);
    }));
    filas(costos).forEach(([mes, ms]) => {
        const k = `${origen}_${pid}`;
        if (!ms[k] || typeof ms[k] !== "object") return;
        anotar("costos_agente", `agente_costos/${mes}/${destino}_${pid}`, Object.assign({}, ms[k], { cid: destino }));
        m[`agente_costos/${mes}/${k}`] = null;
    });
    [["notas", notas], ["normas", normas]].forEach(([t, o]) => filas(o).forEach(([k, x]) => { if (x.proyecto === `${origen}/${pid}`) anotar("memoria_agente", `agente_memoria/${t}/${k}/proyecto`, `${destino}/${pid}`); }));
    filas(notifCli).forEach(([k, x]) => {
        if (x.pid !== pid) return;
        anotar("notificaciones_cliente", `notificaciones/clientes/${destino}/${k}`, Object.assign({}, x, x.cid ? { cid: destino } : {}));
        m[`notificaciones/clientes/${origen}/${k}`] = null;
    });
    if (asistidos) { anotar("requerimientos_asistidos", `requerimientos_asistidos/${destino}/${pid}`, asistidos); m[`requerimientos_asistidos/${origen}/${pid}`] = null; }
    if (gantt) { anotar("cronograma_viejo", `gantt/${destino}/${pid}`, gantt); m[`gantt/${origen}/${pid}`] = null; }

    const quedan = Object.keys((await leer(`proyectos/${origen}`)) || {}).filter((k) => k !== pid).length;
    const plan = { proyecto: pO.nombre, pid, de: { cid: origen, cliente: (cliO && cliO.nombre) || origen }, a: { cid: destino, cliente: cliD.nombre || destino },
        subcliente: sub || null, espacio, licitaciones: Object.keys(nuevo.licitaciones || {}).length, cotizaciones: Object.keys((pO.agente && pO.agente.conversaciones_meta) || {}).length,
        pagos_del_cliente: Object.keys(pO.pagos || {}).length, se_reescribe: cambios, quedan_en_origen: quedan,
        nota: `El cliente ${(cliO && cliO.nombre) || origen} no se borra${quedan ? "" : " (queda vacío)"}. Los archivos no se mueven: sus enlaces siguen andando.` };
    if (bloqueos.length) return Object.assign({ ok: false, bloqueado: bloqueos }, plan);
    if (b.vista_previa === true) return Object.assign({ ok: true, vista_previa: true }, plan);

    const sello = new Date(almacen.ahora()).toISOString().replace(/[:.]/g, "-");
    const respaldo = `respaldos/mover_cliente/${sello}-${origen}-${pid}.json`;
    await almacen.subirArchivo(respaldo, Buffer.from(JSON.stringify({ fecha: almacen.ahora(), por: quien, origen, destino, pid, proyecto: pO,
        cambios_afuera: m, cid_viejo_en_esas_rutas: origen })), "application/json");
    nuevo.cliente_cambiado.respaldo = respaldo;
    m[`proyectos/${destino}/${pid}`] = nuevo;
    m[`proyectos/${origen}/${pid}`] = null;
    await almacen.actualizarVarios(m);
    return Object.assign({ ok: true, movido: true, respaldo }, plan);
}

const ARCHIVOS = [/^respaldos\/mover_cliente\/[A-Za-z0-9_.-]+\.json$/];

module.exports = { moverProyectoCliente, RUTAS, ARCHIVOS, ErrorPedido };
