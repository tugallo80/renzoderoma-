/**
 * Herramienta del conector para el contador (functions/impuestos): Excel del Registro de Compras y Ventas (formato SIAT)
 * y PDF con las facturas escaneadas de un período, con enlaces de descarga. No cambia ningún dato: por eso Kay la puede
 * usar desde WhatsApp (usar_conector solo corre herramientas de lectura).
 */
const IMP = require("../impuestos");

module.exports = function crear({ falla, acotar }) {
    return [
        {
            def: {
                name: "paquete_contador",
                title: "Compras y ventas para el contador (Impuestos)",
                description: "Arma lo que pide el contador para Impuestos Nacionales de un mes (o de varios, hasta 12): "
                    + "EXCEL del Registro de Compras y Ventas (hojas Resumen, Compras_SIAT y Ventas_SIAT con las columnas del SIAT, Detalle con proyecto y enlace a cada factura, Observaciones) "
                    + "y PDF con el resumen de IVA/IT por mes, un índice de todas las facturas con su página, los libros de compras y ventas y las facturas (fotos a página completa; las que vinieron en PDF, con sus páginas originales). "
                    + "Lee lo mismo que Tesorería → Impuestos (compras facturadas y facturas de venta; las anuladas no cuentan). Devuelve los totales "
                    + "(ventas, débito 13%, IT 3%, compras, crédito 13%, saldo IVA), las observaciones (facturas sin código de autorización, NIT incompleto, "
                    + "sin foto, repetidas) y los enlaces https de descarga. No cambia datos. Con muchas fotos tarda: si se corta, repetí el mismo pedido "
                    + "(si nada cambió, devuelve los mismos archivos al toque; con forzar: true lo rearma igual). Decile al dueño las observaciones antes de que lo mande.",
                inputSchema: { type: "object", properties: {
                    mes: { type: "string", description: "AAAA-MM, ej. 2026-11 (\"el mes pasado\": calculalo con la fecha de hoy)." },
                    desde: { type: "string", description: "AAAA-MM (en vez de mes, para varios meses)." },
                    hasta: { type: "string", description: "AAAA-MM." },
                    incluir: { type: "string", enum: ["ambos", "excel", "pdf"], description: "Por defecto ambos." },
                    forzar: { type: "boolean", description: "true: lo rearma sí o sí (sin esto, devuelve los mismos archivos si no cambió ninguna factura, compra, venta ni adjunto del período)." },
                } },
                annotations: { readOnlyHint: true, openWorldHint: false },
            },
            async correr(almacen, uid, e) {
                try { return await IMP.paquete(acotar(almacen, IMP.RUTAS), e); }
                catch (err) { if (err instanceof IMP.ErrorImpuestos) falla(err.message); throw err; }
            },
        },
    ];
};
