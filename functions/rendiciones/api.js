/**
 * Rendición de cuentas de la plata entregada a un trabajador o contratista para gastos (caja chica): una sola lógica para
 * Tesorería (/api/rendiciones) y Kay por WhatsApp. Usa el nodo que ya existía: /caja_chica/{wid}/{depositos, gastos}
 * (lo leen la app del trabajador y la fórmula de finanzas del proyecto, que solo cuenta los gastos aprobados).
 *
 *   entregado: depósitos (lo que el dueño le dio)
 *   gastos:    lo que rindió, con foto del recibo. Si lo carga el trabajador (Kay por WhatsApp) queda "pendiente" hasta que el
 *              dueño lo aprueba; si lo carga el dueño, queda "aprobado". Con proyecto (pid) cuenta como gasto del proyecto
 *              al aprobarse (functions/proyectos/finanzas.js).
 *   devuelto:  lo que devolvió (o se le descontó de la mano de obra al liquidar): /caja_chica/{wid}/devoluciones
 *   saldo en mano = entregado − devuelto − gastos aprobados − gastos pendientes   (lo que le queda; negativo = el dueño le debe)
 *   saldo de la cuenta (17/12) = entregado − devuelto − rendido (aprobado): > 0 "a favor de Rubik" (el trabajador devuelve),
 *              < 0 "a favor del trabajador" (Rubik le debe). Es lo que entra en la liquidación (functions/rendiciones/liquidacion.js)
 * La rendición es SOLO la plata para compras; la mano de obra va en la licitación. Se cruzan en la liquidación.
 *
 * Operaciones (la persona: worker_id, o telefono si coincide con uno solo en Personal):
 *   estado         {worker_id|telefono, desde?, hasta?, cid?, pid?} → movimientos, totales y saldo (con cid/pid: solo ese proyecto)
 *   resumen        {}                                              → todas las personas con movimientos: saldo y pendientes
 *   proyecto       {cid, pid}                                      → por persona, la plata para gastos de ese proyecto (Compras del proyecto)
 *   entregar       {persona, monto, fecha?, concepto?, cid?, pid?, medio?, foto?, nro?}
 *   registrar_gasto {persona, monto, concepto, fecha?, cid?, pid?, proveedor?, foto?, nro?, item?, compra_id?}   (via whatsapp del trabajador → pendiente)
 *                  item = id o n del ítem del presupuesto; compra_id = la compra del proyecto (historial_compras) que es este gasto:
 *                  ese gasto ya cuenta en el proyecto como compra, así que no se suma otra vez (finanzas.js). Con compra_id y
 *                  sin monto, el monto, la fecha, el proveedor y la foto salen de la compra (rendir una compra ya cargada).
 *   devolver       {persona, monto, fecha?, concepto?, cid?, pid?, medio?, foto?, nro?}   (devolución de lo que le sobró)
 *   nro (de transacción, comprobante o factura): si ya está cargado para esa persona, no se repite (devuelve el que estaba)
 *   aprobar / rechazar {persona, id, motivo?}                      (gastos pendientes)
 *   anular         {persona, tipo: deposito|gasto, id, motivo}
 *   adjuntar_comprobante {persona, tipo: deposito|devolucion|gasto, id, foto, reemplazar?}  (la foto que faltaba, después)
 *   estado/proyecto traen sin_comprobante: lo que cuenta y no tiene foto (un gasto vinculado a una compra usa la foto de la compra)
 *   crear_link     {persona, cid?, pid?, dias?}  → link personal a rendir.html (mini app sin login) · revocar_link {id} · links {persona}
 * Gastos con detalle: items [{detalle, cantidad, unidad, precio}] → el monto es la suma (subtotal = cantidad × precio).
 * El link (functions/rendiciones/link.js) guarda solo el hash del token en /rendicion_links (cerrado a la app).
 * Escrituras idempotentes, con quién y cuándo; nada se borra.
 */
const crypto = require("crypto");
const C = require("../operaciones/comun");
const Avisos = require("../avisos");
const { falla, r2, texto, numero, fecha, id } = C;

const MEDIOS = ["transferencia", "qr", "efectivo", "otro"];
function fmBs(n) { return (Number(n) || 0).toLocaleString("es-BO", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
const NO_CUENTAN = ["rechazado", "anulado"];

const RUTAS = [
    /^caja_chica(\/|$)/,
    /^compras_facturadas\/[^/]+(\/(anulada|anulada_info|comprobante))?$/,   // crédito fiscal de una factura rendida, al aprobarla
    ...Avisos.RUTAS,
    /^rendicion_links(\/|$)/,
    /^personal$/,
    /^personal\/[^/]+\/(nombre|telefono)$/,
    /^proyectos\/[^/]+\/[^/]+\/nombre$/,
    /^proyectos\/[^/]+\/[^/]+\/(presupuesto\/items|historial_compras)$/,   // vincular un gasto a un ítem o a una compra del proyecto
    /^clientes\/[^/]+\/(nombre|empresa)$/,
    /^operaciones_idem(\/|$)/,
];
const ARCHIVOS = [/^rendiciones\/[A-Za-z0-9_-]+\/\d{4}-\d{2}\/[A-Za-z0-9_-]+\.(jpg|png|webp|pdf)$/];

const valores = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, v]) => v && typeof v === "object");
const soloDigitos = (t) => String(t || "").replace(/\D/g, "");
const montoDe = (x) => Number(x.monto_total != null ? x.monto_total : x.monto) || 0;
/** Número de transacción, comprobante o factura (solo letras y números), para no cargar dos veces lo mismo. */
const nroDe = (x) => String(x == null ? "" : x).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 40) || null;
const fechaDe = (x) => String(x.fecha || "").slice(0, 10) || (x.timestamp ? new Date(x.timestamp).toISOString().slice(0, 10) : "");

/** worker_id, o el teléfono de quien escribe por WhatsApp (últimos 8 dígitos, como en Bolivia). */
async function persona(almacen, b) {
    if (b.worker_id) {
        const wid = id(b.worker_id, "Trabajador");
        const nombre = await almacen.leer(`personal/${wid}/nombre`);
        if (nombre == null) falla("No existe esa persona en Personal.", 404);
        return { wid, nombre: String(nombre) };
    }
    const tel = soloDigitos(b.telefono).slice(-8);
    if (tel.length < 7) falla("Decí de quién es la rendición (worker_id o teléfono).");
    const ps = valores(await almacen.leer("personal")).filter(([, w]) => soloDigitos(w.telefono).slice(-8) === tel);
    if (!ps.length) falla("Ese número no está en Personal.", 404);
    if (ps.length > 1) falla(`Ese número está en ${ps.length} personas: ${ps.map(([k, w]) => `${w.nombre} (${k})`).join(", ")}. Pasá worker_id.`, 409);
    return { wid: ps[0][0], nombre: String(ps[0][1].nombre || ps[0][0]) };
}

async function proyectoOpcional(almacen, b) {
    if (!b.cid && !b.pid) return null;
    const cid = id(b.cid, "Cliente"), pid = id(b.pid, "Proyecto");
    const nombre = await almacen.leer(`proyectos/${cid}/${pid}/nombre`);
    if (nombre == null) falla("No existe el proyecto.", 404);
    return { cid, pid, nombre: String(nombre) };
}

async function subirFoto(almacen, wid, f, ident, foto) {
    const comp = C.leerComprobante(foto);
    if (!comp) return null;
    return almacen.subirArchivo(`rendiciones/${wid}/${f.slice(0, 7)}/${ident}.${comp.ext}`, comp.buf, comp.mime, { token: crypto.randomUUID() });
}

/** filtro: (movimiento crudo) → bool, para quedarse con un proyecto (los totales también salen de ese proyecto). */
function calcular(caja, desde, hasta, filtro) {
    const enRango = (f) => (!desde || f >= desde) && (!hasta || f <= hasta);
    const ok = filtro || (() => true);
    const deps = valores(caja && caja.depositos).filter(([, d]) => ok(d)).map(([k, d]) => ({ id: k, tipo: "deposito", fecha: fechaDe(d), monto: r2(montoDe(d)), concepto: d.nota || d.concepto || "Entrega",
        proyecto: d.proyecto || null, pid: d.pid || null, medio: d.medio || null, nro: d.nro || null, comprobante: d.comprobante || null, estado: d.anulado ? "anulado" : "entregado", por: d.registrado_por || null,
        liquidacion: d.liquidacion || undefined }));
    const dev = valores(caja && caja.devoluciones).filter(([, d]) => ok(d)).map(([k, d]) => ({ id: k, tipo: "devolucion", fecha: fechaDe(d), monto: r2(montoDe(d)), concepto: d.nota || d.concepto || "Devolución",
        proyecto: d.proyecto || null, pid: d.pid || null, medio: d.medio || null, nro: d.nro || null, comprobante: d.comprobante || null, estado: d.anulado ? "anulado" : "devuelto", por: d.registrado_por || null,
        liquidacion: d.liquidacion || undefined }));
    const gas = valores(caja && caja.gastos).filter(([, g]) => ok(g)).map(([k, g]) => ({ id: k, tipo: "gasto", fecha: fechaDe(g), monto: r2(montoDe(g)),
        concepto: g.concepto || g.descripcion || g.desc || g.proveedor || "Gasto", proveedor: g.proveedor || null, proyecto: g.proyecto || null, pid: g.pid || null,
        comprobante: g.comprobante || (Array.isArray(g.fotos) ? g.fotos[0] : null) || null, estado: g.estado || "aprobado", motivo: g.motivo_rechazo || null, por: g.registrado_por || null,
        nro: g.nro || (g.factura && g.factura.nro) || null, item: g.item || undefined, compra_id: g.compra_id || undefined, cid: g.cid || undefined }));
    const movs = deps.concat(dev, gas).filter((m) => enRango(m.fecha)).sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
    const suma = (l) => r2(l.reduce((s, m) => s + m.monto, 0));
    // el saldo es de toda la historia (no del rango): lo que tiene en mano hoy
    const entregado = suma(deps.filter((d) => d.estado !== "anulado"));
    const devuelto = suma(dev.filter((d) => d.estado !== "anulado"));
    const aprobado = suma(gas.filter((g) => g.estado === "aprobado" || !g.estado));
    const pendiente = suma(gas.filter((g) => g.estado === "pendiente"));
    return {
        movimientos: movs,
        totales: { entregado, devuelto, gastado_aprobado: aprobado, pendiente_de_aprobar: pendiente, rechazado: suma(gas.filter((g) => g.estado === "rechazado")),
            saldo_en_mano: r2(entregado - devuelto - aprobado - pendiente) },
        saldo: saldoCuenta(entregado, devuelto, aprobado, pendiente),
        en_rango: { entregado: suma(movs.filter((m) => m.tipo === "deposito" && m.estado !== "anulado")), gastado: suma(movs.filter((m) => m.tipo === "gasto" && !NO_CUENTAN.includes(m.estado))) },
        pendientes: gas.filter((g) => g.estado === "pendiente").map((g) => g.id),
        sin_comprobante: sinComprobante(movs),
    };
}

/** Movimientos que cuentan y no tienen foto del comprobante (para ordenar la rendición: qué falta pedir). */
const sinComprobante = (movs) => movs.filter((m) => !m.comprobante && !["anulado", "rechazado"].includes(m.estado) && !(m.liquidacion && !m.nro && m.tipo !== "gasto"))
    .map((m) => ({ id: m.id, tipo: m.tipo, fecha: m.fecha, monto: m.monto, concepto: m.concepto }));

/** Un gasto vinculado a una compra del proyecto muestra la foto de esa compra (si el gasto no tiene la suya). */
async function comprobantesDeCompras(almacen, r, proy) {
    const faltan = r.movimientos.filter((m) => m.tipo === "gasto" && m.compra_id && !m.comprobante && (m.cid || proy) && m.pid);
    if (!faltan.length) return r;
    const cache = {};
    for (const m of faltan) {
        const cid = m.cid || proy.cid, ruta = `proyectos/${cid}/${m.pid}/historial_compras`;
        if (!(ruta in cache)) cache[ruta] = (await almacen.leer(ruta)) || {};
        const c = Object.entries(cache[ruta]).find(([h, x]) => x && (h === m.compra_id || x.compra_id === m.compra_id));
        if (c && c[1].comprobante) { m.comprobante = c[1].comprobante; m.comprobante_de = "compra"; }
    }
    r.sin_comprobante = sinComprobante(r.movimientos);
    return r;
}

/** Saldo de la cuenta de rendición: entregado − devuelto − rendido (lo aprobado). Los pendientes se avisan aparte. */
function saldoCuenta(entregado, devuelto, rendido, pendiente) {
    const monto = r2(entregado - devuelto - rendido);
    const a_favor = Math.abs(monto) < 0.005 ? null : monto > 0 ? "rubik" : "trabajador";
    return { monto: Math.abs(monto) < 0.005 ? 0 : monto, a_favor,
        texto: !a_favor ? "Cuenta cerrada (saldo 0)" : a_favor === "rubik" ? `A favor de Rubik: Bs ${fmBs(monto)} (el trabajador devuelve)` : `A favor del trabajador: Bs ${fmBs(-monto)} (Rubik le debe)`,
        pendiente_de_aprobar: pendiente || 0 };
}

/** Movimientos de un proyecto: por pid, o por nombre en los registros viejos sin pid (como finanzas.js). */
const delProyecto = (pid, nombre) => {
    const n = String(nombre || "").trim().toLowerCase();
    return (x) => (x.pid ? x.pid === pid : !!n && String(x.proyecto || "").trim().toLowerCase() === n);
};

// ------------------------------------------------------------------ lectura
async function estado(almacen, b) {
    const p = await persona(almacen, b);
    const desde = b.desde ? fecha(b.desde, "Desde") : null, hasta = b.hasta ? fecha(b.hasta, "Hasta") : null;
    const proy = await proyectoOpcional(almacen, b);
    const caja = await almacen.leer(`caja_chica/${p.wid}`);
    const r = await comprobantesDeCompras(almacen, calcular(caja, desde, hasta, proy ? delProyecto(proy.pid, proy.nombre) : null), proy);
    return Object.assign({ worker_id: p.wid, nombre: p.nombre, desde, hasta, proyecto: proy ? proy.nombre : null, cid: proy ? proy.cid : null, pid: proy ? proy.pid : null }, r,
        { nota: r.totales.saldo_en_mano < 0 ? `Gastó ${r2(-r.totales.saldo_en_mano)} Bs más de lo entregado: se le debe.` : null });
}

async function resumen(almacen) {
    const [cajas, ps] = await Promise.all([almacen.leer("caja_chica"), almacen.leer("personal")]);
    const lista = Object.keys(cajas || {}).filter((k) => C.ID.test(k)).map((wid) => {
        const r = calcular(cajas[wid]);
        return { worker_id: wid, nombre: (ps && ps[wid] && ps[wid].nombre) || wid, ...r.totales, pendientes: r.pendientes.length };
    }).filter((x) => x.entregado || x.gastado_aprobado || x.pendiente_de_aprobar)
        .sort((a, b) => b.pendientes - a.pendientes || Math.abs(b.saldo_en_mano) - Math.abs(a.saldo_en_mano));
    return { personas: lista, total_en_mano: r2(lista.reduce((s, x) => s + Math.max(0, x.saldo_en_mano), 0)), gastos_por_aprobar: lista.reduce((s, x) => s + x.pendientes, 0) };
}

async function proyecto(almacen, b) {
    const proy = await proyectoOpcional(almacen, { cid: b.cid, pid: b.pid || falla("Falta el proyecto.") });
    const [cajas, ps] = await Promise.all([almacen.leer("caja_chica"), almacen.leer("personal")]);
    const filtro = delProyecto(proy.pid, proy.nombre);
    const personas = {};
    for (const wid of Object.keys(cajas || {}).filter((k) => C.ID.test(k))) {
        const r0 = calcular(cajas[wid], null, null, filtro);
        if (!r0.movimientos.length) continue;
        const r = await comprobantesDeCompras(almacen, r0, proy);
        personas[wid] = { worker_id: wid, nombre: (ps && ps[wid] && ps[wid].nombre) || wid, totales: r.totales, saldo: r.saldo, movimientos: r.movimientos, pendientes: r.pendientes,
            sin_comprobante: r.sin_comprobante };
    }
    return { cid: proy.cid, pid: proy.pid, proyecto: proy.nombre, personas };
}

// ------------------------------------------------------------------ escritura
const NODO = { deposito: "depositos", devolucion: "devoluciones", gasto: "gastos" };
/** Si ya hay un movimiento (no anulado) de esa persona con ese nro, lo devuelve: [tipo, id, mov]. */
function yaCargado(caja, nro) {
    if (!nro) return null;
    for (const [tipo, nodo] of Object.entries(NODO)) {   // el nro de factura NO: se repite entre proveedores
        const x = valores(caja && caja[nodo]).find(([, m]) => !m.anulado && !NO_CUENTAN.includes(m.estado) && nroDe(m.nro) === nro);
        if (x) return [tipo, x[0], x[1]];
    }
    return null;
}
function repetido(p, nro, ya, saldo) {
    return { ok: true, repetida: true, id: ya[1], tipo: ya[0], worker_id: p.wid, nombre: p.nombre, monto: r2(montoDe(ya[2])), saldo_en_mano: saldo,
        nota: `Ese comprobante (nro ${nro}) ya estaba cargado como ${ya[0]} del ${fechaDe(ya[2])} por Bs ${fmBs(montoDe(ya[2]))}: no se repitió.` };
}

/** entregar (Rubik le da plata para compras) y devolver (él devuelve lo que le sobró): la misma forma, distinto nodo. */
async function movimientoPlata(almacen, b, quien, tipo) {
    const p = await persona(almacen, b);
    const monto = numero(b.monto, "Monto");
    const f = fecha(b.fecha, "Fecha", almacen.ahora());
    const medio = b.medio ? (MEDIOS.includes(b.medio) ? b.medio : falla("Medio inválido (transferencia, qr, efectivo, otro).")) : null;
    const nro = nroDe(b.nro);
    const correr = async () => {
        const caja0 = await almacen.leer(`caja_chica/${p.wid}`);
        const ya = yaCargado(caja0, nro);
        if (ya) return repetido(p, nro, ya, calcular(caja0).totales.saldo_en_mano);
        const proy = await proyectoOpcional(almacen, b);
        const k = almacen.nuevaClave();
        const comprobante = b.foto ? await subirFoto(almacen, p.wid, f, k, b.foto) : null;
        const mov = { monto, fecha: f, nota: texto(b.concepto, 200) || (tipo === "deposito" ? "Entrega para gastos" : "Devolución"), proyecto: proy ? proy.nombre : null, cid: proy ? proy.cid : null, pid: proy ? proy.pid : null,
            medio, nro, comprobante, liquidacion: b.liquidacion || null, registrado_por: quien, timestamp: almacen.ahora() };
        await almacen.escribir(`caja_chica/${p.wid}/${NODO[tipo]}/${k}`, mov);
        const e = calcular(await almacen.leer(`caja_chica/${p.wid}`), null, null, proy ? delProyecto(proy.pid, proy.nombre) : null);
        return { ok: true, id: k, tipo, worker_id: p.wid, nombre: p.nombre, monto, nro, saldo_en_mano: e.totales.saldo_en_mano, saldo: e.saldo };
    };
    return b.sin_idempotencia === true ? correr() : C.unaVez(almacen, b.idempotencia, correr);
}
const entregar = (almacen, b, quien) => movimientoPlata(almacen, b, quien, "deposito");
const devolver = (almacen, b, quien) => movimientoPlata(almacen, b, quien, "devolucion");

/** Ítem del presupuesto (id o n) del proyecto → {id, n, desc}. */
async function itemDelProyecto(almacen, proy, ref) {
    if (ref == null || ref === "") return null;
    if (!proy) falla("Para vincular un ítem, pasá el proyecto (cid y pid).");
    const raw = await almacen.leer(`proyectos/${proy.cid}/${proy.pid}/presupuesto/items`);
    const items = Array.isArray(raw) ? raw : Object.keys(raw || {}).reduce((a, k) => { a[Number(k)] = raw[k]; return a; }, []);
    const r = String(ref).trim();
    const n = items.findIndex((x, i) => x && x.type !== "chapter" && ((x.id && x.id === r) || String(i) === r));
    if (n < 0) falla(`No hay un ítem ${r} en el presupuesto del proyecto.`);
    return { id: items[n].id || null, n, desc: texto(items[n].desc, 120) };
}
async function compraDelProyecto(almacen, proy, cid) {
    if (!cid) return null;
    if (!proy) falla("Para vincular una compra, pasá el proyecto (cid y pid).");
    const k = id(cid, "Compra");
    const hist = (await almacen.leer(`proyectos/${proy.cid}/${proy.pid}/historial_compras`)) || {};
    const c = Object.entries(hist).find(([h, x]) => x && (h === k || x.compra_id === k));
    if (!c) falla(`No hay una compra ${k} en el proyecto.`);
    return { compra_id: c[1].compra_id || c[0], total: r2(c[1].total), proveedor: c[1].proveedor || null, comprobante: c[1].comprobante || null, nota: c[1].nota || null, fecha: c[1].fecha || null };
}

/** Renglones del gasto (mini app del link o la pantalla): {desc, cant, und, pu, monto} como ya los muestra la app del trabajador. */
function limpiarItems(items) {
    if (items == null) return null;
    if (!Array.isArray(items) || !items.length) falla("El detalle está vacío.");
    if (items.length > 60) falla("Máximo 60 renglones.");
    return items.map((it, n) => {
        const desc = texto(it && (it.detalle || it.desc), 120) || falla(`Renglón ${n + 1}: falta el detalle.`);
        const cant = numero(it.cantidad != null ? it.cantidad : it.cant, `Cantidad del renglón ${n + 1}`);
        const pu = numero(it.precio != null ? it.precio : it.pu, `Precio del renglón ${n + 1}`);
        return { desc, cant, und: texto(it.unidad || it.und, 20) || "und", pu, monto: r2(cant * pu) };
    });
}

/** Factura de un gasto rendido (para el crédito fiscal al aprobarlo): {nit, nro, razon_social?}. */
function limpiarFactura(f) {
    if (!f || typeof f !== "object") return null;
    const nit = String(f.nit || "").replace(/\D/g, "").slice(0, 20), nro = String(f.nro || f.nro_factura || "").replace(/\s/g, "").slice(0, 30);
    if (!nit && !nro) return null;
    if (!nit || !nro) falla("Para la factura hacen falta el NIT y el número.");
    return { nit, nro, razon_social: texto(f.razon_social, 120) || null };
}

async function registrarGasto(almacen, b, quien) {
    const p = await persona(almacen, b);
    const factura = limpiarFactura(b.factura);
    const items = limpiarItems(b.items);
    // rendir una compra ya cargada en el proyecto: monto, proveedor, fecha y foto salen de la compra si no se dicen
    const compra0 = b.compra_id && b.monto == null && !items ? await compraDelProyecto(almacen, await proyectoOpcional(almacen, b), b.compra_id) : null;
    const monto = items ? r2(items.reduce((s, it) => s + it.monto, 0)) : compra0 ? compra0.total : numero(b.monto, "Monto");
    if (monto <= 0) falla("El total tiene que ser mayor a cero.");
    if (monto > 200000) falla("El total es demasiado alto para una rendición: revisalo.");
    const concepto = texto(b.concepto, 200) || (items ? items.map((it) => it.desc).join(", ").slice(0, 200) : "")
        || (compra0 ? texto(compra0.nota && compra0.nota !== "Compra" ? compra0.nota : `Compra${compra0.proveedor ? " a " + compra0.proveedor : ""}`, 200) : "");
    if (!concepto) falla("Falta en qué se gastó (concepto).");
    const f = fecha(b.fecha || (compra0 && compra0.fecha) || undefined, "Fecha", almacen.ahora());
    const nro = nroDe(b.nro);
    // lo que carga el trabajador queda para que el dueño lo apruebe; lo que carga el dueño (app o su WhatsApp) va aprobado
    const esDueno = quien.rol === "dueño";
    return C.unaVez(almacen, b.idempotencia, async () => {
        const caja0 = await almacen.leer(`caja_chica/${p.wid}`);
        const ya = yaCargado(caja0, nro);
        if (ya) return repetido(p, nro, ya, calcular(caja0).totales.saldo_en_mano);
        const proy = await proyectoOpcional(almacen, b);
        const item = await itemDelProyecto(almacen, proy, b.item);
        const compra = await compraDelProyecto(almacen, proy, b.compra_id);
        const k = almacen.nuevaClave();
        const comprobante = b.foto ? await subirFoto(almacen, p.wid, f, k, b.foto) : (compra && compra.comprobante) || null;
        const g = { monto, monto_total: monto, fecha: f, concepto, proveedor: texto(b.proveedor, 120) || (compra && compra.proveedor) || null, items: items || null, factura,
            nro, item: item || null, compra_id: compra ? compra.compra_id : null,
            proyecto: proy ? proy.nombre : null, cid: proy ? proy.cid : null, pid: proy ? proy.pid : null, comprobante,
            estado: esDueno ? "aprobado" : "pendiente", registrado_por: quien, timestamp: almacen.ahora(),
            ...(esDueno ? { aprobado_por: { por: quien, fecha: almacen.ahora() } } : {}) };
        const m = { [`caja_chica/${p.wid}/gastos/${k}`]: g };
        if (g.estado === "pendiente") {
            // aviso para el dueño por WhatsApp (Kay): functions/avisos
            const [ra, va] = Avisos.entrada(almacen, { tipo: "rendicion_por_aprobar",
                texto: `🧾 ${p.nombre} rindió ${fmBs(monto)} Bs${proy ? " en " + proy.nombre : ""}: ${concepto}${items ? ` (${items.length} renglón${items.length === 1 ? "" : "es"})` : ""}`
                    + `${comprobante ? ", con recibo" : ", sin recibo"}${factura ? `, factura ${factura.nro}` : ""}. Está por aprobar.`,
                datos: { worker_id: p.wid, nombre: p.nombre, gasto_id: k, monto, concepto, proveedor: g.proveedor, proyecto: proy ? proy.nombre : null,
                    cid: proy ? proy.cid : null, pid: proy ? proy.pid : null, renglones: items ? items.length : 0, con_recibo: !!comprobante, con_factura: !!factura,
                    comprobante: comprobante || null, via: quien.via } });
            m[ra] = va;
        }
        await almacen.actualizarVarios(m);
        const e = calcular(await almacen.leer(`caja_chica/${p.wid}`));
        return { ok: true, id: k, worker_id: p.wid, nombre: p.nombre, estado: g.estado, saldo_en_mano: e.totales.saldo_en_mano, con_comprobante: !!comprobante,
            nro, item: item || undefined, compra_id: g.compra_id || undefined,
            nota: compra ? `Vinculado a la compra ${compra.compra_id} (Bs ${fmBs(compra.total)}): ya cuenta en el proyecto como compra, no se suma otra vez.` : undefined };
    }).then(async (r) => { if (r && r.estado === "pendiente" && !r.repetida) r.aviso = await Avisos.empujar(almacen); return r; });
}

/** Crédito fiscal de la factura de un gasto aprobado (Impuestos lee /compras_facturadas). No va a /compras: el gasto ya cuenta
 *  en el proyecto por la caja chica (sumarlo como compra lo contaría dos veces). */
function creditoFiscal(m, g, gid, wid, nombre) {
    if (!g.factura || g.credito_fiscal) return;
    m[`compras_facturadas/${gid}`] = { nit: g.factura.nit, proveedor: g.proveedor || g.factura.razon_social || null, razon_social: g.factura.razon_social || null,
        nro_factura: g.factura.nro, cuf: null, monto: Number(g.monto_total || g.monto) || 0, fecha: g.fecha, descripcion: `Rendición de ${nombre}: ${g.concepto || ""}`.slice(0, 200),
        comprobante: g.comprobante || null, origen: "rendicion", rendicion: { worker_id: wid, gasto_id: gid }, proyecto: g.proyecto || null, timestamp: Date.now() };
}

async function decidir(almacen, b, quien, aprobar) {
    const p = await persona(almacen, b);
    const gid = id(b.id, "Gasto");
    const motivo = texto(b.motivo, 200) || null;
    if (!aprobar && !motivo) falla("Falta el motivo del rechazo.");
    return C.unaVez(almacen, b.idempotencia, async () => {
        const ruta = `caja_chica/${p.wid}/gastos/${gid}`;
        const g = await almacen.leer(ruta);
        if (!g) falla("No existe ese gasto.", 404);
        if ((g.estado || "aprobado") !== "pendiente") falla(`Ese gasto ya está ${g.estado || "aprobado"}.`, 409);
        const m = { [`${ruta}/estado`]: aprobar ? "aprobado" : "rechazado" };
        m[`${ruta}/${aprobar ? "aprobado_por" : "rechazado_por"}`] = { por: quien, fecha: almacen.ahora() };
        if (!aprobar) m[`${ruta}/motivo_rechazo`] = motivo;
        if (aprobar && g.factura && !g.credito_fiscal) { creditoFiscal(m, g, gid, p.wid, p.nombre); m[`${ruta}/credito_fiscal`] = true; }
        await almacen.actualizarVarios(m);
        const e = calcular(await almacen.leer(`caja_chica/${p.wid}`));
        return { ok: true, id: gid, estado: aprobar ? "aprobado" : "rechazado", saldo_en_mano: e.totales.saldo_en_mano };
    });
}

async function anular(almacen, b, quien) {
    const p = await persona(almacen, b);
    const tipo = NODO[b.tipo] || falla("tipo: deposito, devolucion o gasto.");
    const k = id(b.id, "Movimiento");
    const motivo = texto(b.motivo, 200);
    if (!motivo) falla("Falta el motivo.");
    return C.unaVez(almacen, b.idempotencia, async () => {
        const ruta = `caja_chica/${p.wid}/${tipo}/${k}`;
        const x = await almacen.leer(ruta);
        if (!x) falla("No existe ese movimiento.", 404);
        const info = { motivo, por: quien, fecha: almacen.ahora() };
        const m = tipo !== "gastos"
            ? { [`${ruta}/anulado`]: true, [`${ruta}/anulado_info`]: info }
            : { [`${ruta}/estado`]: "anulado", [`${ruta}/anulado_info`]: info };
        if (tipo === "gastos" && x.credito_fiscal) { m[`compras_facturadas/${k}/anulada`] = true; m[`compras_facturadas/${k}/anulada_info`] = info; }
        await almacen.actualizarVarios(m);
        const e = calcular(await almacen.leer(`caja_chica/${p.wid}`));
        return { ok: true, id: k, saldo_en_mano: e.totales.saldo_en_mano };
    });
}

/** Foto del comprobante de un movimiento ya cargado (fondo, devolución o gasto). No pisa una foto que ya está, salvo reemplazar: true. */
async function adjuntarComprobante(almacen, b, quien) {
    const p = await persona(almacen, b);
    const tipo = NODO[b.tipo] || falla("tipo: deposito, devolucion o gasto.");
    const k = id(b.id, "Movimiento");
    if (!b.foto) falla("Falta la foto del comprobante.");
    return C.unaVez(almacen, b.idempotencia, async () => {
        const ruta = `caja_chica/${p.wid}/${tipo}/${k}`;
        const x = await almacen.leer(ruta);
        if (!x) falla("No existe ese movimiento.", 404);
        if (x.comprobante && b.reemplazar !== true) falla("Ese movimiento ya tiene comprobante. Para cambiarlo, reemplazar: true.", 409);
        const f = String(x.fecha || "").slice(0, 10) || fecha(null, "Fecha", almacen.ahora());
        const url = await subirFoto(almacen, p.wid, f, `${k}-${almacen.ahora().toString(36)}`, b.foto);
        const m = { [`${ruta}/comprobante`]: url, [`${ruta}/comprobante_agregado`]: { por: quien, fecha: almacen.ahora(), reemplazo: !!x.comprobante } };
        if (tipo === "gastos" && x.credito_fiscal) m[`compras_facturadas/${k}/comprobante`] = url;
        await almacen.actualizarVarios(m);
        return { ok: true, id: k, tipo: b.tipo, worker_id: p.wid, nombre: p.nombre, comprobante: url };
    });
}

// ------------------------------------------------------------------ link personal (mini app sin login)
const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex").slice(0, 40);
const DIAS_LINK = 30;

async function crearLink(almacen, b, quien) {
    const p = await persona(almacen, b);
    const dias = Math.min(Math.max(parseInt(b.dias, 10) || DIAS_LINK, 1), 90);
    return C.unaVez(almacen, b.idempotencia, async () => {
        const proy = await proyectoOpcional(almacen, b);
        const token = crypto.randomBytes(24).toString("base64url");
        const h = hashToken(token);
        const vence = almacen.ahora() + dias * 86400000;
        await almacen.escribir(`rendicion_links/${h}`, { wid: p.wid, nombre: p.nombre, cid: proy ? proy.cid : null, pid: proy ? proy.pid : null,
            proyecto: proy ? proy.nombre : null, creado: almacen.ahora(), vence, activo: true, creado_por: quien });
        return { ok: true, id: h, url: `https://rubikbolivia.com/rendir.html#${token}`, vence: new Date(vence).toISOString().slice(0, 10), nombre: p.nombre, proyecto: proy ? proy.nombre : null };
    });
}
async function revocarLink(almacen, b, quien) {
    const h = String(b.id || "");
    if (!/^[a-f0-9]{40}$/.test(h)) falla("Link inválido.");
    const l = await almacen.leer(`rendicion_links/${h}`);
    if (!l) falla("No existe ese link.", 404);
    await almacen.actualizarVarios({ [`rendicion_links/${h}/activo`]: false, [`rendicion_links/${h}/revocado`]: { por: quien, fecha: almacen.ahora() } });
    return { ok: true, id: h };
}
async function links(almacen, b) {
    const p = await persona(almacen, b);
    const ahora = almacen.ahora();
    const ls = valores(await almacen.leer("rendicion_links")).filter(([, l]) => l.wid === p.wid)
        .map(([h, l]) => ({ id: h, proyecto: l.proyecto || null, creado: new Date(l.creado).toISOString().slice(0, 10), vence: new Date(l.vence).toISOString().slice(0, 10),
            vigente: !!l.activo && l.vence > ahora, usado: l.usado || 0 }))
        .sort((a, z) => String(z.creado).localeCompare(String(a.creado)));
    return { worker_id: p.wid, nombre: p.nombre, links: ls };
}
/** Para el link: valida el token y devuelve {wid, nombre, cid, pid, proyecto, h}. */
async function porToken(almacen, token) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ""))) falla("Link inválido.", 401);
    const h = hashToken(token);
    const l = await almacen.leer(`rendicion_links/${h}`);
    if (!l || !l.activo) falla("Este link ya no está activo. Pedile uno nuevo a Rubik.", 401);
    if (l.vence <= almacen.ahora()) falla("Este link venció. Pedile uno nuevo a Rubik.", 401);
    return Object.assign({ h }, l);
}

const LECTURA = { estado, resumen, proyecto, links };
const ESCRITURA = { crear_link: crearLink, revocar_link: revocarLink, entregar, devolver, registrar_gasto: registrarGasto, aprobar: (a, b, q) => decidir(a, b, q, true), rechazar: (a, b, q) => decidir(a, b, q, false), anular, adjuntar_comprobante: adjuntarComprobante };

function atender(almacen, b, quienCrudo, viaPorDefecto) {
    return C.responder("rendiciones", async () => {
        const accion = b && b.accion;
        if (Object.prototype.hasOwnProperty.call(LECTURA, accion)) return LECTURA[accion](almacen, b);
        if (Object.prototype.hasOwnProperty.call(ESCRITURA, accion)) return ESCRITURA[accion](almacen, b, C.limpiarQuien(quienCrudo || b.registrado_por, viaPorDefecto || "app"));
        falla("Acción desconocida.");
    });
}

module.exports = { atender, calcular, porToken, estado, registrarGasto, hashToken, RUTAS, ARCHIVOS, MEDIOS, persona, proyectoOpcional, delProyecto, nroDe, entregar, devolver, fmBs };
