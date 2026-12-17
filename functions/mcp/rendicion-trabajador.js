/**
 * Herramientas del conector para la RENDICIÓN DE COMPRAS de un trabajador y su LIQUIDACIÓN en un proyecto (17/12).
 * La misma lógica que la app y Kay (functions/rendiciones/api.js y liquidacion.js). Kay por WhatsApp las ve como rubik_*.
 *
 *   ver_rendicion               solo lectura: entregado, devuelto, rendido, saldo (a favor de quién) y movimientos
 *   registrar_fondo_rendicion   entrega (o devolución) de plata para compras      ┐ vista previa → sí del dueño → confirmar
 *   registrar_gasto_rendicion   gasto rendido (ítem del presupuesto, compra)      │ (confirmar: true + firma + confirmacion)
 *   pagar_liquidacion           pago repartido: cierra la rendición y el resto     │ idempotentes por nro de transacción
 *                               va a la mano de obra                               │ o comprobante
 *   pasar_pago_a_rendicion      un pago de la licitación que era plata de compras  ┘
 *   ver_liquidacion             mano de obra ± rendición = NETO A PAGAR (y el PDF, con pdf: true)
 */
const crypto = require("crypto");
const R = require("../rendiciones/api");
const LIQ = require("../rendiciones/liquidacion");

const REGISTRADO_POR = {
    type: "object", description: "Quién pide el cambio: {rol: dueño|supervisor|compras|…, nombre, telefono?}. Va al registro.",
    properties: { rol: { type: "string", maxLength: 30 }, nombre: { type: "string", maxLength: 80 }, telefono: { type: "string", maxLength: 20 } },
    required: ["rol", "nombre"],
};
const IDEM = { type: "string", minLength: 6, maxLength: 200, description: "Clave única del pedido (ej. el id del mensaje): repetirla no repite el cambio." };
const BASE = {
    worker_id: { type: "string", description: "worker_id del trabajador (de buscar_trabajador)." },
    cid: { type: "string", description: "Id del cliente." }, pid: { type: "string", description: "Id del proyecto." },
};
const CONFIRMAR = {
    confirmar: { type: "boolean", description: "false (por defecto) = VISTA PREVIA, no cambia nada. true = registrar lo que viste: con firma y confirmacion." },
    firma: { type: "string", maxLength: 40, description: "La firma que devolvió la vista previa (asegura que se confirma lo mismo que se mostró)." },
    confirmacion: { type: "string", maxLength: 300, description: "Lo que respondió el dueño al ver la vista previa (textual)." },
    idempotencia: IDEM, registrado_por: REGISTRADO_POR,
};
const FOTO = { type: "object", properties: { datos_base64: { type: "string" }, mime: { type: "string" } }, required: ["datos_base64"],
    description: "Opcional: foto o PDF del comprobante en base64. Si no la tenés, se pega después con adjuntar_comprobante o en la app (📎)." };
const NRO = { type: "string", maxLength: 60, description: "Número de transacción, comprobante o recibo: si ya está cargado, no se repite." };
const FECHA = { type: "string", description: "AAAA-MM-DD (por defecto hoy)." };
const MEDIO = { type: "string", enum: R.MEDIOS };
const firmar = (o) => crypto.createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 16);
const sinControl = ({ confirmar: _c, firma: _f, confirmacion: _x, idempotencia: _i, registrado_por: _r, ...resto }) => resto;

module.exports = function crear({ falla, acotar }) {
    const al = (almacen) => acotar(almacen, LIQ.RUTAS);
    const quienDe = (uid, rp) => ({ uid, rol: rp && rp.rol, nombre: rp && rp.nombre, telefono: rp && rp.telefono, via: (rp && rp.via) || "claude" });
    async function correr(mod, almacen, accion, args, quien) {
        const r = await mod.atender(al(almacen), Object.assign({}, args, { accion }), quien);
        if (r.status !== 200) falla((r.cuerpo && r.cuerpo.error) || `Error ${r.status}`);
        return r.cuerpo;
    }
    const exigirConfirmacion = (e) => {
        if (!String(e.confirmacion || "").trim()) falla("Falta confirmacion: lo que respondió el dueño al ver la vista previa.");
        if (!e.registrado_por || !e.registrado_por.rol) falla("Falta registrado_por.");
    };
    /** Vista previa → confirmar de una escritura simple de la rendición (entregar, devolver, registrar_gasto). */
    async function previaYConfirmar(almacen, uid, e, accion, describir) {
        const args = sinControl(e);
        const est = await correr(R, almacen, "estado", { worker_id: e.worker_id, cid: e.cid, pid: e.pid }, null);
        const nro = R.nroDe(e.nro);
        const ya = nro && est.movimientos.find((m) => R.nroDe(m.nro) === nro && !["anulado", "rechazado"].includes(m.estado));
        const firma = firmar({ accion, args });
        if (e.confirmar !== true) {
            return { vista_previa: describir(est), ya_cargado: ya ? `Ese nro (${nro}) ya está cargado: ${ya.tipo} del ${ya.fecha} por Bs ${R.fmBs(ya.monto)} («${ya.concepto}»). Si confirmás, no se repite.` : undefined,
                saldo_actual: est.saldo.texto, firma, confirmar: `Mostrale esto al dueño. Con su sí, repetí lo mismo con confirmar: true, firma: "${firma}" y confirmacion (su respuesta).` };
        }
        exigirConfirmacion(e);
        if (String(e.firma || "") !== firma) falla("Los datos cambiaron desde la vista previa: pedila de nuevo y mostrásela al dueño.");
        const r = await correr(R, almacen, accion, Object.assign({}, args, { idempotencia: e.idempotencia }), quienDe(uid, e.registrado_por));
        const despues = await correr(R, almacen, "estado", { worker_id: r.worker_id || e.worker_id, cid: e.cid, pid: e.pid }, null);
        return Object.assign({}, r, { rendicion: despues.saldo.texto });
    }

    return [
        {
            def: {
                name: "ver_rendicion",
                title: "Ver la rendición de compras de un trabajador",
                description: "SOLO LECTURA. Rendición de COMPRAS de un trabajador en un proyecto (la plata que se le dio para comprar; NO la mano de obra, que es la licitación): entregado, devuelto, rendido (gastos aprobados), por aprobar, SALDO y a favor de quién (\"a favor de Rubik\" = él devuelve; \"a favor del trabajador\" = Rubik le debe), y cada movimiento (fecha, monto, concepto, proveedor, nro, ítem, compra vinculada, comprobante), y sin_comprobante (lo que falta respaldar con foto). Para el neto con la mano de obra: ver_liquidacion.",
                inputSchema: { type: "object", properties: Object.assign({}, BASE, { telefono: { type: "string", description: "En vez de worker_id." } }), required: ["cid", "pid"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const r = await correr(R, almacen, "estado", { worker_id: e.worker_id, telefono: e.telefono, cid: e.cid, pid: e.pid }, null);
                return { trabajador: r.nombre, worker_id: r.worker_id, proyecto: r.proyecto, saldo: r.saldo, totales: r.totales,
                    movimientos: r.movimientos.map(({ por: _p, ...m }) => m), pendientes_de_aprobar: r.pendientes.length || undefined,
                    sin_comprobante: r.sin_comprobante,
                    aviso: r.sin_comprobante.length ? `Faltan ${r.sin_comprobante.length} comprobante(s): pedíselos al dueño y pegalos con adjuntar_comprobante.` : undefined };
            },
        },
        {
            def: {
                name: "registrar_fondo_rendicion",
                title: "Registrar plata para compras (rendición)",
                description: "Registra plata que Rubik le ENTREGÓ a un trabajador para COMPRAS de un proyecto (fecha, monto, medio, nro de transacción), o lo que él DEVOLVIÓ (tipo: devolucion). No es mano de obra: los anticipos y pagos de trabajo van en la licitación (modificar_licitacion → registrar_pago). Primero sin confirmar (VISTA PREVIA, no cambia nada); mostrásela al dueño y con su sí repetí con confirmar: true, la firma y su respuesta. Si el nro ya está cargado, no se repite.",
                inputSchema: { type: "object", properties: Object.assign({}, BASE, {
                    tipo: { type: "string", enum: ["entrega", "devolucion"], description: "Por defecto entrega." },
                    monto: { type: "number", minimum: 0.01 }, fecha: FECHA, medio: MEDIO, nro: NRO,
                    concepto: { type: "string", maxLength: 200, description: "Ej. \"Para materiales del carrito\"." }, foto: FOTO,
                }, CONFIRMAR), required: ["worker_id", "cid", "pid", "monto", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const accion = e.tipo === "devolucion" ? "devolver" : "entregar";
                const { tipo: _t, ...resto } = e;
                return previaYConfirmar(almacen, uid, resto, accion, (est) => ({
                    trabajador: est.nombre, proyecto: est.proyecto, que: accion === "entregar" ? "ENTREGA de plata para compras" : "DEVOLUCIÓN de plata para compras",
                    monto: e.monto, fecha: e.fecha || "hoy", medio: e.medio || null, nro: R.nroDe(e.nro), concepto: e.concepto || null }));
            },
        },
        {
            def: {
                name: "registrar_gasto_rendicion",
                title: "Registrar un gasto rendido (rendición de compras)",
                description: "Registra un GASTO que el trabajador rindió de la plata para compras (fecha, proveedor, concepto, monto, nro del comprobante o factura), opcionalmente vinculado a un ÍTEM del presupuesto (item: id o n) y a una COMPRA del proyecto ya cargada (compra_id, de ver_cobros_proyecto → proveedores): vinculado a una compra, no se suma dos veces al costo del proyecto, y con compra_id y SIN monto, el monto, la fecha, el proveedor y la foto salen de la compra (rendir una compra ya cargada; compra_id de rendicion_proyecto). Lo que carga el dueño queda aprobado. Vista previa → sí del dueño → confirmar: true con la firma. Si el nro ya está cargado, no se repite. La foto: foto, o después con adjuntar_comprobante o en la app (📎).",
                inputSchema: { type: "object", properties: Object.assign({}, BASE, {
                    monto: { type: "number", minimum: 0.01 }, concepto: { type: "string", maxLength: 200 }, proveedor: { type: "string", maxLength: 120 },
                    fecha: FECHA, nro: NRO,
                    item: { type: "string", description: "Opcional: id o n del ítem del presupuesto (ver_presupuesto)." },
                    compra_id: { type: "string", description: "Opcional: id de la compra del proyecto que es este gasto." },
                    factura: { type: "object", properties: { nit: { type: "string" }, nro: { type: "string" }, razon_social: { type: "string" } }, description: "Opcional: si hay factura (para el crédito fiscal)." },
                    foto: FOTO,
                }, CONFIRMAR), required: ["worker_id", "cid", "pid", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                if (!e.compra_id && !(e.monto > 0)) falla("Falta el monto (o compra_id para rendir una compra ya cargada).");
                if (!e.compra_id && !String(e.concepto || "").trim()) falla("Falta el concepto.");
                return previaYConfirmar(almacen, uid, e, "registrar_gasto", (est) => ({
                    trabajador: est.nombre, proyecto: est.proyecto, que: "GASTO rendido", monto: e.monto || "el de la compra", concepto: e.concepto || "el de la compra", con_foto: !!e.foto, proveedor: e.proveedor || null,
                    fecha: e.fecha || "hoy", nro: R.nroDe(e.nro), item: e.item || null, compra_id: e.compra_id || null, factura: e.factura || null,
                    efecto: e.monto ? `El saldo de la rendición baja Bs ${R.fmBs(e.monto)}.` : "El saldo de la rendición baja lo que dice la compra." }));
            },
        },
        {
            def: {
                name: "ver_liquidacion",
                title: "Ver la liquidación de un trabajador",
                description: "Liquidación de un trabajador en un proyecto: saldo del contrato de MANO DE OBRA (licitación: contrato, extras, anticipos y pagos) ± saldo de la RENDICIÓN DE COMPRAS = NETO A PAGAR, con el detalle de las dos cuentas. Con pdf: true genera también el PDF para mandarle (enlace de descarga); no cambia datos (solo guarda el PDF). Para pagar: pagar_liquidacion.",
                inputSchema: { type: "object", properties: Object.assign({}, BASE, { pdf: { type: "boolean" }, lid: { type: "string", description: "Para el PDF, si tiene más de un contrato en el proyecto." } }), required: ["worker_id", "cid", "pid"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const liq = await correr(LIQ, almacen, "liquidacion", { worker_id: e.worker_id, cid: e.cid, pid: e.pid }, null);
                const salida = Object.assign({}, liq, { rendicion: Object.assign({}, liq.rendicion, { movimientos: liq.rendicion.movimientos.map(({ por: _p, ...m }) => m) }) });
                if (e.pdf === true) {
                    const cs = liq.mano_de_obra.contratos;
                    const lid = e.lid || (cs.length === 1 ? cs[0].lid : null);
                    if (!lid) falla(cs.length ? `Tiene ${cs.length} contratos: pasá lid para el PDF.` : "No tiene contrato de mano de obra en este proyecto: para la rendición sola, el PDF sale de la app (Compras → PDF).");
                    const D = require("../documentos");
                    const alD = acotar(almacen, D.RUTAS.concat(LIQ.RUTAS));
                    let doc;
                    try { doc = await D.TIPOS.liquidacion(alD, { cid: e.cid, pid: e.pid, id: lid }); }
                    catch (err) { if (err && err.status) falla(err.message); throw err; }
                    const buf = Buffer.from(doc.doc.output("arraybuffer"));
                    const url = await alD.subirArchivo(`documentos/${e.cid}/${e.pid}/${doc.nombre}`, buf, "application/pdf", { token: crypto.randomUUID() });
                    salida.pdf = { nombre: doc.nombre, url, paginas: doc.doc.getNumberOfPages() };
                }
                return salida;
            },
        },
        {
            def: {
                name: "pagar_liquidacion",
                title: "Pagar la liquidación de un trabajador",
                description: "Registra un PAGO de la liquidación y lo REPARTE solo: si la rendición está a favor del trabajador, una parte la cierra (reembolso) y el resto va a la mano de obra; si está a favor de Rubik, ese saldo se descuenta de la mano de obra (compensación, sin plata) y el pago va entero a la mano de obra. Primero sin confirmar: VISTA PREVIA con el reparto y la firma (no cambia nada); mostrásela al dueño y con su sí repetí con confirmar: true, firma y confirmacion. Idempotente por nro de transacción.",
                inputSchema: { type: "object", properties: Object.assign({}, BASE, {
                    monto: { type: "number", minimum: 0.01 }, fecha: FECHA, medio: MEDIO, nro: NRO,
                    lid: { type: "string", description: "Si tiene más de un contrato en el proyecto: a cuál va." },
                }, CONFIRMAR), required: ["worker_id", "cid", "pid", "monto", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                if (e.confirmar === true) exigirConfirmacion(e);
                return correr(LIQ, almacen, "pagar_liquidacion", Object.assign(sinControl(e), { confirmar: e.confirmar === true, firma: e.firma, idempotencia: e.idempotencia }), quienDe(uid, e.registrado_por));
            },
        },
        {
            def: {
                name: "pasar_pago_a_rendicion",
                title: "Pasar un pago de la licitación a la rendición",
                description: "Corrige un pago cargado en la LICITACIÓN (mano de obra) que en realidad era plata de la RENDICIÓN DE COMPRAS: sale de la licitación (con historial) y entra en la rendición como entrega, con su fecha, nro y comprobante. El neto de la liquidación no cambia. pago = clave del pago (ver_licitacion → pagos). Vista previa → sí del dueño → confirmar: true con la firma.",
                inputSchema: { type: "object", properties: Object.assign({ cid: BASE.cid, pid: BASE.pid, lid: { type: "string" }, pago: { type: "string" },
                    motivo: { type: "string", maxLength: 300 } }, CONFIRMAR), required: ["cid", "pid", "lid", "pago", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                if (e.confirmar === true) exigirConfirmacion(e);
                return correr(LIQ, almacen, "pasar_pago_a_rendicion", Object.assign(sinControl(e), { confirmar: e.confirmar === true, firma: e.firma, idempotencia: e.idempotencia }), quienDe(uid, e.registrado_por));
            },
        },
    ];
};
