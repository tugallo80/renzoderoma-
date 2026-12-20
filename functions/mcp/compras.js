/**
 * Compras y gastos por el conector: la MISMA regla que la app y Kay (functions/compras/api.js → registrar). Una compra deja
 * todo en su lugar: el egreso (/compras), el gasto del proyecto (historial_compras + gasto_total), el crédito fiscal si es
 * factura (/compras_facturadas, lo lee Impuestos), el proveedor y sus precios. No se duplica: la misma factura (proveedor y
 * número, o CUF) o la misma idempotencia devuelven la compra que ya estaba.
 */
const crypto = require("crypto");
const C = require("../compras/api");
const L = require("../licitaciones/api");
const R = require("../rendiciones/api");

const FOTO = { type: "object", properties: { datos_base64: { type: "string" }, mime: { type: "string" } }, required: ["datos_base64"],
    description: "Foto o PDF del comprobante en base64 (JPG, PNG, WEBP o PDF, hasta 8 MB)." };

const P_ID = { type: "string" };

module.exports = function crear({ falla, acotar }) {
    return [
        {
            def: {
                name: "registrar_compra",
                title: "Registrar una compra o gasto",
                description: "Anota una COMPRA o GASTO (ej. una factura de gasolina, material, un servicio) con la misma regla que la app y Kay: "
                    + "queda como egreso, como gasto del proyecto (si das cid y pid), como crédito fiscal si es factura (Impuestos) y en la base de proveedores. "
                    + "Solo con lo que dice la factura o el dueño: no inventes montos, NIT ni números. La misma factura no se carga dos veces (devuelve la que ya está). "
                    + "Sin proyecto, es un gasto de funcionamiento del taller: pasá categoria. Para anular una compra mal cargada, hacelo desde la app (Tesorería).",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string", description: "Id del cliente del proyecto (si va a un proyecto)." },
                    pid: { type: "string", description: "Id del proyecto (si va a un proyecto)." },
                    proveedor: { type: "string", maxLength: 120, description: "Nombre del proveedor (ej. \"Surtidor Vardona\")." },
                    nit: { type: "string", description: "NIT del proveedor (obligatorio si es factura)." },
                    factura: { type: "string", description: "Número de la factura. Sin número = compra sin factura (recibo): no da crédito fiscal." },
                    cuf: { type: "string", description: "Opcional: código de autorización (CUF) de la factura." },
                    fecha: { type: "string", description: "AAAA-MM-DD (la de la factura). Por defecto, hoy." },
                    total: { type: "number", description: "Total pagado en Bs (el de la factura)." },
                    detalle: { type: "array", maxItems: 50, items: { type: "object", properties: {
                        material: P_ID, cantidad: { type: "number" }, unidad: P_ID, precio: { type: "number" },
                    } }, description: "Opcional: renglones de la factura [{material, cantidad, unidad, precio}] (ej. 50,279 L de gasolina especial a 6,96). Pueden no sumar exacto al total por redondeo." },
                    nota: { type: "string", maxLength: 500, description: "Opcional: para qué fue, aclaraciones." },
                    medio_pago: { type: "string", enum: C.MEDIOS, description: "Cómo se pagó." },
                    pagado_por: { type: "string", maxLength: 80, description: "Opcional: quién pagó." },
                    a_nombre_de: { type: "string", maxLength: 160, description: "Opcional: a nombre de quién salió la factura (razón social del comprador). Queda en la nota." },
                    categoria: { type: "string", enum: C.CATEGORIAS, description: "Solo sin proyecto: gasto de funcionamiento del taller." },
                    idempotencia: { type: "string", description: "Opcional: id del mensaje o la foto de origen, para no duplicar si se repite el pedido." },
                    foto: FOTO,
                }, required: ["total"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const conFactura = !!String(e.factura || "").trim();
                const nota = [String(e.nota || "").trim(), e.a_nombre_de ? `Factura a nombre de ${String(e.a_nombre_de).trim()}` : ""].filter(Boolean).join(" · ");
                const items = Array.isArray(e.detalle) && e.detalle.length ? e.detalle.map((d) => ({ material: d.material, cantidad: d.cantidad, unidad: d.unidad, precio: d.precio })) : undefined;
                const idem = String(e.idempotencia || "").trim() || "mcp_" + crypto.createHash("sha256")
                    .update(JSON.stringify([e.cid || "", e.pid || "", e.nit || "", e.factura || "", e.fecha || "", e.total, e.proveedor || ""])).digest("hex").slice(0, 32);
                const pedido = {
                    accion: "registrar", idempotencia: idem.length >= 6 ? idem : `mcp_${idem}`, total: e.total, fecha: e.fecha || undefined,
                    cid: e.cid || undefined, pid: e.pid || undefined,
                    proveedor: { nombre: e.proveedor || undefined, nit: e.nit || undefined },
                    factura: conFactura ? { nit: e.nit, razon_social: e.proveedor || undefined, nro: e.factura, cuf: e.cuf || undefined, fecha: e.fecha || undefined, monto: e.total } : undefined,
                    items, items_referencia: items ? true : undefined, nota: nota || undefined,
                    pagado_con: e.medio_pago ? { medio: e.medio_pago, persona: e.pagado_por || undefined } : undefined,
                    categoria: e.categoria || undefined,
                    foto: e.foto && e.foto.datos_base64 ? { datos_base64: e.foto.datos_base64, mime: e.foto.mime } : undefined,
                };
                const servicio = String(uid || "").startsWith("servicio:");
                const quien = { uid: servicio ? null : uid, rol: servicio ? "oficina" : "dueño", nombre: servicio ? "Oficina (Kay)" : null, via: "agente" };
                const r = await C.atender(acotar(almacen, C.RUTAS), pedido, quien);
                if (r.status !== 200) falla((r.cuerpo && r.cuerpo.error) || `no se pudo registrar (${r.status})`);
                console.log("[rubikMcp] registrar_compra", JSON.stringify({ id: r.cuerpo.id, repetida: !!r.cuerpo.repetida, pid: e.pid || null, total: e.total }));
                return Object.assign({ ok: true }, r.cuerpo, {
                    credito_fiscal: conFactura ? "sí (queda en Tesorería → Impuestos)" : "no (sin número de factura)",
                    aviso: r.cuerpo.repetida ? "Esa compra ya estaba registrada: no se volvió a cargar." : undefined,
                    sin_comprobante: e.foto ? undefined : "Quedó SIN foto del comprobante: pegala después con adjuntar_comprobante (o desde la app, botón 📎).",
                });
            },
        },
        {
            def: {
                name: "adjuntar_comprobante",
                title: "Pegar el comprobante que faltaba",
                description: "Pega la foto (o PDF) del comprobante a algo YA cargado que no la tiene: una compra del proyecto (tipo compra, id = compra_id, "
                    + "de rendicion_proyecto), un movimiento de la rendición de un trabajador (tipo deposito | devolucion | gasto, worker_id e id, de ver_rendicion → sin_comprobante) "
                    + "o un PAGO de mano de obra de una licitación (tipo pago: cid, pid, lid y el id del pago o su nro de transacción, de ver_licitacion). "
                    + "No pisa una foto que ya está, salvo reemplazar: true. No cambia montos. Kay lo hace con la foto que le mandan por WhatsApp.",
                inputSchema: { type: "object", properties: {
                    tipo: { type: "string", enum: ["compra", "deposito", "devolucion", "gasto", "pago"] },
                    id: { type: "string", description: "compra_id, id del movimiento de la rendición, o id del pago de la licitación." },
                    cid: { type: "string", description: "Solo para tipo pago." }, pid: { type: "string", description: "Solo para tipo pago." },
                    lid: { type: "string", description: "Solo para tipo pago: id de la licitación." },
                    nro: { type: "string", maxLength: 60, description: "Solo para tipo pago, en vez de id: nro de transacción del pago (ej. el del QR)." },
                    worker_id: { type: "string", description: "Solo para la rendición." },
                    foto: FOTO,
                    reemplazar: { type: "boolean" },
                    idempotencia: { type: "string", minLength: 6, maxLength: 200 },
                    registrado_por: { type: "object", properties: { rol: { type: "string" }, nombre: { type: "string" }, telefono: { type: "string" } } },
                }, required: ["tipo", "foto"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const rp = e.registrado_por || {};
                const quien = { uid, rol: rp.rol || "dueño", nombre: rp.nombre || null, telefono: rp.telefono || null, via: rp.rol ? "whatsapp" : "claude" };
                if (e.tipo !== "pago" && !e.id) falla("Falta el id.");
                if (e.tipo === "pago") {
                    if (!e.cid || !e.pid || !e.lid) falla("Para un pago de licitación: cid, pid y lid.");
                    if (!e.id && !e.nro) falla("Falta el id del pago o su nro de transacción.");
                    const rp2 = await L.atender(acotar(almacen, L.RUTAS), { accion: "adjuntar_comprobante_pago", cid: e.cid, pid: e.pid, lid: e.lid, pago: e.id || undefined, nro: e.nro || undefined,
                        foto: e.foto, reemplazar: e.reemplazar === true,
                        idempotencia: e.idempotencia || `adjuntar-pago-${e.lid}-${e.id || e.nro}-` + crypto.createHash("sha256").update(String(e.foto && e.foto.datos_base64 || "")).digest("hex").slice(0, 16) }, quien);
                    if (rp2.status !== 200) falla((rp2.cuerpo && rp2.cuerpo.error) || `no se pudo (${rp2.status})`);
                    return Object.assign({ ok: true }, rp2.cuerpo);
                }
                const r = e.tipo === "compra"
                    ? await C.atender(acotar(almacen, C.RUTAS), { accion: "adjuntar_comprobante", id: e.id, foto: e.foto, reemplazar: e.reemplazar === true }, quien)
                    : await R.atender(acotar(almacen, R.RUTAS), { accion: "adjuntar_comprobante", worker_id: e.worker_id || falla("Falta worker_id."), tipo: e.tipo, id: e.id, foto: e.foto,
                        reemplazar: e.reemplazar === true,
                        idempotencia: e.idempotencia || `adjuntar-${e.tipo}-${e.id}-` + crypto.createHash("sha256").update(String(e.foto && e.foto.datos_base64 || "")).digest("hex").slice(0, 16) }, quien);
                if (r.status !== 200) falla((r.cuerpo && r.cuerpo.error) || `no se pudo (${r.status})`);
                return Object.assign({ ok: true }, r.cuerpo);
            },
        },
    ];
};
