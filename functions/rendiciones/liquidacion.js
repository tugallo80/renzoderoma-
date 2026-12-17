/**
 * LIQUIDACIÓN de un trabajador en un proyecto (17/12): cruza sus dos cuentas, que van separadas:
 *   - MANO DE OBRA (la licitación, functions/licitaciones/api.js): contrato + extras − pagos de trabajo (anticipos y pagos).
 *   - RENDICIÓN DE COMPRAS (functions/rendiciones/api.js, /caja_chica/{wid}): plata entregada para comprar − devuelto − rendido.
 *   NETO A PAGAR = saldo de la mano de obra − saldo de la rendición
 *     (rendición a favor de Rubik: el trabajador tiene plata de Rubik → se descuenta; a favor del trabajador: Rubik le debe → se suma).
 *
 * Operaciones (las usan la app por /api/rendiciones, el conector y Kay):
 *   liquidacion           {worker_id | telefono, cid, pid}                  → las dos cuentas con su detalle y el neto
 *   pagar_liquidacion     {worker_id, cid, pid, monto, lid?, fecha?, medio?, nro?, foto?, confirmar?, firma?}
 *       Sin confirmar: VISTA PREVIA de cómo se reparte el pago y una firma. Con confirmar: true y la misma firma, lo registra:
 *       - rendición a favor del trabajador (Rubik le debe D): primero se cierra la rendición (entrega "reembolso", hasta D) y
 *         el resto va a la mano de obra como pago.
 *       - rendición a favor de Rubik (él tiene H): se descuenta H de la mano de obra (pago tipo descuento_rendicion en la
 *         licitación + devolución en la rendición, que la cierra) y el pago en plata va entero a la mano de obra.
 *   pasar_pago_a_rendicion {cid, pid, lid, pago, motivo, confirmar?, firma?} → un pago de la licitación que en realidad era plata
 *       para compras sale de la mano de obra (anular_pago, con historial) y entra en la rendición como entrega, con su fecha, nro
 *       y comprobante. El neto de la liquidación no cambia: solo se ordena en qué cuenta está.
 * Idempotencia: por el nro de la transacción (o la clave de idempotencia). La firma asegura que se confirma lo que se vio.
 */
const crypto = require("crypto");
const C = require("../operaciones/comun");
const R = require("./api");
const L = require("../licitaciones/api");
const { falla, r2, texto, numero, fecha } = C;

const RUTAS = R.RUTAS.concat(L.RUTAS);
const ARCHIVOS = R.ARCHIVOS.concat(L.ARCHIVOS);
const FUERA = ["anulada", "rechazado", "eliminado"];
const fm = R.fmBs;

/** Firma de una vista previa: el mismo pedido sobre los mismos saldos. */
const firmar = (o) => crypto.createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 16);

async function cuentas(almacen, b) {
    const p = await R.persona(almacen, b);
    const proy = await R.proyectoOpcional(almacen, { cid: b.cid || falla("Falta el proyecto (cid, pid)."), pid: b.pid });
    const [lics, caja] = await Promise.all([almacen.leer(`proyectos/${proy.cid}/${proy.pid}/licitaciones`), almacen.leer(`caja_chica/${p.wid}`)]);
    const contratos = Object.entries(lics || {}).filter(([, l]) => l && typeof l === "object" && l.worker_id === p.wid && !FUERA.includes(l.estado))
        .map(([lid, l]) => {
            const s = L.resumen(lid, l);
            return { lid, estado: s.estado, tipo: s.tipo, contrato: s.contrato, extras: s.extras, pagado: s.pagado, saldo: s.saldo, pagos: L.pagosDe(l) };
        });
    const rend = R.calcular(caja, null, null, R.delProyecto(proy.pid, proy.nombre));
    return { p, proy, contratos, rend };
}

function armar({ p, proy, contratos, rend }) {
    const mo = r2(contratos.reduce((s, c) => s + c.saldo, 0));
    const t = rend.totales, s = rend.saldo;
    const neto = r2(mo - s.monto);
    const avisos = [];
    if (t.pendiente_de_aprobar > 0) avisos.push(`Hay Bs ${fm(t.pendiente_de_aprobar)} de gastos rendidos por aprobar: no entran en la liquidación hasta que se aprueben.`);
    if (!contratos.length) avisos.push("No tiene contrato de mano de obra (licitación) en este proyecto.");
    return {
        worker_id: p.wid, nombre: p.nombre, cid: proy.cid, pid: proy.pid, proyecto: proy.nombre,
        mano_de_obra: { saldo: mo, contratos },
        rendicion: { entregado: t.entregado, devuelto: t.devuelto, rendido: t.gastado_aprobado, por_aprobar: t.pendiente_de_aprobar,
            saldo: s.monto, a_favor: s.a_favor, texto: s.texto, movimientos: rend.movimientos },
        neto_a_pagar: neto,
        explicacion: `Mano de obra: saldo Bs ${fm(mo)}. Rendición de compras: ${s.texto}. `
            + (neto >= 0 ? `NETO A PAGAR al trabajador: Bs ${fm(neto)}.` : `El trabajador le debe a Rubik Bs ${fm(-neto)}.`),
        avisos,
    };
}

async function liquidacion(almacen, b) { return armar(await cuentas(almacen, b)); }

/** Cómo se reparte un pago de la liquidación entre las dos cuentas. */
function reparto(liq, monto, lid) {
    const conSaldo = liq.mano_de_obra.contratos;
    let c = lid ? conSaldo.find((x) => x.lid === lid) : null;
    if (lid && !c) falla(`El trabajador no tiene la licitación ${lid} en este proyecto.`);
    if (!c) {
        if (conSaldo.length === 1) c = conSaldo[0];
        else if (conSaldo.length > 1) falla(`Tiene ${conSaldo.length} contratos en este proyecto: decí a cuál va el pago (lid): ${conSaldo.map((x) => `${x.lid} (saldo ${fm(x.saldo)})`).join(", ")}.`);
    }
    const s = liq.rendicion.saldo;
    const pasos = [];
    let resto = monto;
    if (s < 0) {
        // Rubik le debe la rendición: el pago la cierra primero
        const cierra = r2(Math.min(-s, monto));
        pasos.push({ cuenta: "rendicion", tipo: "deposito", monto: cierra, concepto: "Reembolso de la rendición de compras (liquidación)" });
        resto = r2(monto - cierra);
    } else if (s > 0) {
        // él tiene plata de Rubik: se descuenta de la mano de obra (no es plata que se mueve)
        if (!c) falla("La rendición está a favor de Rubik y no hay contrato de mano de obra de donde descontarla: que devuelva la plata (devolver).");
        const desc = r2(Math.min(s, Math.max(c.saldo, 0)));
        if (desc > 0) {
            pasos.push({ cuenta: "mano_de_obra", lid: c.lid, tipo: "descuento_rendicion", monto: desc, concepto: "Saldo de la rendición de compras descontado (liquidación)", sin_plata: true });
            pasos.push({ cuenta: "rendicion", tipo: "devolucion", monto: desc, concepto: "Descontado de la mano de obra (liquidación)", sin_plata: true });
        }
    }
    if (resto > 0) {
        if (!c) falla(`Sobran Bs ${fm(resto)} y no hay contrato de mano de obra en este proyecto: pagá solo lo de la rendición (Bs ${fm(monto - resto)}).`);
        pasos.push({ cuenta: "mano_de_obra", lid: c.lid, tipo: "pago", monto: resto, concepto: "Pago de mano de obra (liquidación)" });
    }
    return { lid: c ? c.lid : null, pasos };
}

async function pagarLiquidacion(almacen, b, quien) {
    const monto = numero(b.monto, "Monto");
    const f = fecha(b.fecha, "Fecha", almacen.ahora());
    const medio = b.medio ? (R.MEDIOS.includes(b.medio) ? b.medio : falla("Medio inválido (transferencia, qr, efectivo, otro).")) : null;
    const nro = R.nroDe(b.nro);
    const base = await cuentas(almacen, b);
    const liq = armar(base);
    // ya cargado (mismo nro en la licitación o en la rendición): no se repite
    if (nro) {
        const enLic = liq.mano_de_obra.contratos.some((c) => c.pagos.some((x) => R.nroDe(x.nro) === nro));
        const enRend = liq.rendicion.movimientos.some((m) => R.nroDe(m.nro) === nro && m.estado !== "anulado");
        if (enLic || enRend) return { ok: true, repetida: true, nota: `El pago con nro ${nro} ya está cargado: no se repitió.`, liquidacion: liq };
    }
    const rep = reparto(liq, monto, b.lid ? String(b.lid) : null);
    const firma = firmar({ w: base.p.wid, pid: base.proy.pid, monto, f, nro, rep, neto: liq.neto_a_pagar });
    const vista = {
        trabajador: base.p.nombre, proyecto: base.proy.nombre, monto, fecha: f, medio, nro,
        antes: { mano_de_obra: liq.mano_de_obra.saldo, rendicion: liq.rendicion.texto, neto_a_pagar: liq.neto_a_pagar },
        reparto: rep.pasos.map((x) => `${x.cuenta === "rendicion" ? "Rendición" : "Mano de obra"}: ${x.concepto} Bs ${fm(x.monto)}${x.sin_plata ? " (compensación, sin plata)" : ""}`),
        despues_neto_a_pagar: r2(liq.neto_a_pagar - monto),
    };
    if (b.confirmar !== true) {
        return { vista_previa: vista, firma, confirmar: `Mostrale el reparto al dueño. Con su sí, repetí con confirmar: true, firma: "${firma}" y la confirmación.` };
    }
    if (String(b.firma || "") !== firma) falla("Los saldos o el pedido cambiaron desde la vista previa: volvé a pedirla y mostrásela al dueño.", 409);
    const clave = b.idempotencia || (nro ? `liquidacion-${base.p.wid}-${nro}` : null);
    return C.unaVez(almacen, clave, async () => {
        const liqId = almacen.nuevaClave();
        const marca = { id: liqId, pid: base.proy.pid, nro };
        const hechos = [];
        for (const x of rep.pasos) {
            if (x.cuenta === "rendicion") {
                const r = await (x.tipo === "deposito" ? R.entregar : R.devolver)(almacen, { worker_id: base.p.wid, cid: base.proy.cid, pid: base.proy.pid, monto: x.monto, fecha: f,
                    concepto: x.concepto, medio: x.sin_plata ? "otro" : medio, nro: x.sin_plata ? null : nro, foto: x.sin_plata ? null : b.foto, liquidacion: marca, sin_idempotencia: true }, quien);
                hechos.push({ cuenta: "rendicion", tipo: x.tipo, id: r.id, monto: x.monto });
            } else {
                const r = await L.OPS.registrar_pago(almacen, { cid: base.proy.cid, pid: base.proy.pid, lid: x.lid, monto: x.monto, fecha: f, concepto: x.concepto, tipo: x.tipo,
                    pagado_con: medio && !x.sin_plata ? { medio } : null, nro: x.sin_plata ? null : nro, foto: x.sin_plata ? null : b.foto, rendicion: marca }, quien);
                hechos.push({ cuenta: "mano_de_obra", tipo: x.tipo, lid: x.lid, pago: r.pago, monto: x.monto });
            }
        }
        const despues = armar(await cuentas(almacen, b));
        return { ok: true, liquidacion_id: liqId, hechos, neto_a_pagar: despues.neto_a_pagar, mano_de_obra: despues.mano_de_obra.saldo, rendicion: despues.rendicion.texto };
    });
}

async function pasarPagoARendicion(almacen, b, quien) {
    const lid = C.id(b.lid, "Licitación"), pk = C.id(b.pago, "Pago");
    const cid = C.id(b.cid, "Cliente"), pid = C.id(b.pid, "Proyecto");
    const l = await almacen.leer(`proyectos/${cid}/${pid}/licitaciones/${lid}`);
    if (!l) falla("No existe la licitación.", 404);
    const pago = (l.pagos || {})[pk];
    if (!pago) falla("No existe ese pago en la licitación (puede que ya se haya pasado).", 404);
    if (!l.worker_id) falla("La licitación no tiene trabajador.");
    const motivo = texto(b.motivo, 300) || "Era plata de la rendición de compras, no mano de obra";
    const monto = r2(pago.monto);
    const antes = await liquidacion(almacen, { worker_id: l.worker_id, cid, pid });
    const firma = firmar({ lid, pk, monto, f: pago.fecha || null, neto: antes.neto_a_pagar });
    const vista = { trabajador: antes.nombre, proyecto: antes.proyecto,
        pago: { pago: pk, fecha: pago.fecha || null, monto, concepto: pago.concepto || pago.nota || null, nro: pago.nro || null, comprobante: pago.comprobante || null },
        cambio: `Sale de la mano de obra (la licitación queda con Bs ${fm(monto)} menos pagado) y entra en la rendición de compras como entrega de Bs ${fm(monto)}.`,
        neto_a_pagar: { antes: antes.neto_a_pagar, despues: antes.neto_a_pagar, nota: "El neto no cambia: solo cambia de cuenta." } };
    if (b.confirmar !== true) return { vista_previa: vista, firma, confirmar: `Mostrale el cambio al dueño. Con su sí, repetí con confirmar: true, firma: "${firma}".` };
    if (String(b.firma || "") !== firma) falla("La licitación o los saldos cambiaron desde la vista previa: volvé a pedirla.", 409);
    return C.unaVez(almacen, b.idempotencia || `pasar-${lid}-${pk}`, async () => {
        const dep = await R.entregar(almacen, { worker_id: l.worker_id, cid, pid, monto, fecha: pago.fecha || undefined,
            concepto: texto(`${pago.concepto || pago.nota || "Pago"} (pasado desde la licitación: ${motivo})`, 200),
            medio: pago.pagado_con && R.MEDIOS.includes(pago.pagado_con.medio) ? pago.pagado_con.medio : null,
            nro: pago.nro || null, sin_idempotencia: true, liquidacion: { desde_licitacion: lid, pago: pk } }, quien);
        if (dep.repetida) falla(`Ya hay en la rendición un movimiento con el nro ${pago.nro}: revisalo antes de pasar el pago.`, 409);
        // el comprobante (si tenía) queda en la entrega nueva
        if (pago.comprobante) await almacen.escribir(`caja_chica/${l.worker_id}/depositos/${dep.id}/comprobante`, pago.comprobante);
        await L.OPS.anular_pago(almacen, { cid, pid, lid, pago: pk, motivo: `Pasado a la rendición de compras (entrega ${dep.id}): ${motivo}` }, quien);
        const despues = await liquidacion(almacen, { worker_id: l.worker_id, cid, pid });
        return { ok: true, deposito: dep.id, pago_anulado: pk, neto_a_pagar: despues.neto_a_pagar, mano_de_obra: despues.mano_de_obra.saldo, rendicion: despues.rendicion.texto };
    });
}

function atender(almacen, b, quienCrudo) {
    return C.responder("liquidacion", async () => {
        const accion = b && b.accion;
        if (accion === "liquidacion") return liquidacion(almacen, b);
        const quien = C.limpiarQuien(quienCrudo || b.registrado_por, "app");
        if (accion === "pagar_liquidacion") return pagarLiquidacion(almacen, b, quien);
        if (accion === "pasar_pago_a_rendicion") return pasarPagoARendicion(almacen, b, quien);
        falla("Acción desconocida.");
    });
}

module.exports = { atender, liquidacion, pagarLiquidacion, pasarPagoARendicion, reparto, RUTAS, ARCHIVOS, ACCIONES: ["liquidacion", "pagar_liquidacion", "pasar_pago_a_rendicion"] };
