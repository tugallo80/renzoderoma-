/**
 * Pasar un proyecto de espacio (Rubik ↔ Sociedad Rubik × Strativa) sin cambiarlo de cliente: la misma operación que la app
 * usa para un cliente entero (functions/sociedad/api.js → moverProyecto), con respaldo en Storage. Cambia datos: primero
 * vista_previa, y solo con el sí del dueño confirmado: true.
 */
const S = require("../sociedad/api");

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
    ];
};
