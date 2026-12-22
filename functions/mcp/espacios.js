/**
 * Pasar un proyecto de espacio (Rubik ↔ Sociedad Rubik × Strativa) sin cambiarlo de cliente: la misma operación que la app
 * usa para un cliente entero (functions/sociedad/api.js → moverProyecto), con respaldo en Storage. Cambia datos: primero
 * vista_previa, y solo con el sí del dueño confirmado: true.
 */
const S = require("../sociedad/api");
const MC = require("../proyectos/mover-cliente");

module.exports = function crear({ falla, acotar }) {
    return [
        {
            def: {
                name: "mover_proyecto_espacio",
                title: "Pasar un proyecto a la sociedad (o a Rubik)",
                description: "Pasa UN proyecto al espacio sociedad (Sociedad Rubik × Strativa) o de vuelta a rubik, SIN cambiarlo de cliente: no cambia ningún id y todo lo del proyecto (versiones, compras, pagos, licitaciones, cobros, adjuntos y conversaciones del agente) queda donde está; cambia su espacio, el de sus cotizaciones y el de sus requerimientos, con respaldo completo antes. CAMBIA DATOS: primero llamalo con vista_previa: true y mostrale al dueño lo que va a cambiar; recién con su sí, confirmado: true.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, pid: { type: "string" },
                    espacio: { type: "string", enum: ["sociedad", "rubik"] },
                    motivo: { type: "string", maxLength: 300 },
                    vista_previa: { type: "boolean", description: "true: no cambia nada, devuelve lo que cambiaría." },
                    confirmado: { type: "boolean", description: "true solo después del sí del dueño." },
                }, required: ["cid", "pid", "espacio"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const vista = e.vista_previa === true || e.confirmado !== true;
                const servicio = String(uid || "").startsWith("servicio:");
                const quien = { uid: servicio ? null : uid, nombre: servicio ? "Oficina (Kay)" : null };
                try {
                    const r = await S.moverProyecto(acotar(almacen, S.RUTAS), Object.assign({}, e, { vista_previa: vista }), quien);
                    if (vista && !r.sin_cambios) r.siguiente = "Mostrale esto al dueño; con su sí, repetí con confirmado: true.";
                    return r;
                } catch (err) { if (err instanceof S.ErrorPedido) falla(err.message); throw err; }
            },
        },
        {
            def: {
                name: "mover_proyecto_cliente",
                title: "Pasar un proyecto a otro cliente",
                description: "Pasa UN proyecto completo de un cliente a otro (ej. de un cliente suelto PEPSI al cliente STRATIVA con subcliente PEPSI), con el mismo pid: versiones, compras, pagos, cobros, licitaciones, cronograma, adjuntos y conversaciones van con él, y se reescribe el cid en todo lo que lo apunta desde afuera (compras, cobros, facturas de venta, caja chica, licitaciones del trabajador, requerimientos, avisos, memoria del agente…). Mantiene su espacio (sociedad/rubik). Respaldo completo antes; idempotente; el cliente origen NO se borra (puede quedar vacío). Si un cobro reparte entre este proyecto y otros, se bloquea y te dice cuál. CAMBIA DATOS: primero vista_previa: true y mostrale al dueño la lista; recién con su sí, confirmado: true.",
                inputSchema: { type: "object", properties: {
                    cid_origen: { type: "string" }, pid: { type: "string" }, cid_destino: { type: "string" },
                    subcliente: { type: "string", maxLength: 60, description: "Opcional: subcliente (marca) en el destino, ej. PEPSI. Sin esto conserva el que tenía." },
                    motivo: { type: "string", maxLength: 300 },
                    vista_previa: { type: "boolean", description: "true: no cambia nada, devuelve lo que cambiaría." },
                    confirmado: { type: "boolean", description: "true solo después del sí del dueño." },
                }, required: ["cid_origen", "pid", "cid_destino"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const vista = e.vista_previa === true || e.confirmado !== true;
                const servicio = String(uid || "").startsWith("servicio:");
                const quien = { uid: servicio ? null : uid, nombre: servicio ? "Oficina (Kay)" : null };
                try {
                    const r = await MC.moverProyectoCliente(acotar(almacen, MC.RUTAS), Object.assign({}, e, { vista_previa: vista }), quien);
                    if (vista && r.ok && !r.sin_cambios) r.siguiente = "Mostrale esto al dueño; con su sí, repetí con confirmado: true.";
                    return r;
                } catch (err) { if (err instanceof MC.ErrorPedido) falla(err.message); throw err; }
            },
        },
    ];
};
