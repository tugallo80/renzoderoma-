/**
 * Herramientas del conector para OPERAR los proyectos (docs/sesiones/08-operaciones-kay.md): las mismas operaciones de
 * servidor que usan las pantallas (functions/licitaciones/api.js…). Las usan Claude (claude.ai) y Kay (WhatsApp, por
 * kayApi → usar_conector). Las de escritura piden registrado_por e idempotencia y dejan historial en el proyecto.
 */
const L = require("../licitaciones/api");
const P = require("../proyectos");
const E = require("../proyectos/estado");
const ENV = require("../envios");
// Bucket privado de la oficina y empuje a Kay (las pruebas lo reemplazan con globalThis.__rubikDepsEnvios).
let depsEnvios = null;
const dEnv = () => globalThis.__rubikDepsEnvios || depsEnvios || (depsEnvios = ENV.depsReales(require("firebase-admin")));

const REGISTRADO_POR = {
    type: "object", description: "Quién pide el cambio: {rol: dueño|supervisor|compras|…, nombre, telefono?}. Va al historial.",
    properties: { rol: { type: "string", maxLength: 30 }, nombre: { type: "string", maxLength: 80 }, telefono: { type: "string", maxLength: 20 } },
    required: ["rol", "nombre"],
};
const IDEM = { type: "string", minLength: 6, maxLength: 200, description: "Clave única del pedido (ej. el id del mensaje): repetirla no repite el cambio." };
const CONFIRMA = {
    confirmado_por: { type: "string", maxLength: 80, description: "Quién dijo que sí al envío (el usuario), después de ver destino, mensaje y archivo." },
    confirmacion: { type: "string", maxLength: 300, description: "Lo que respondió el usuario al confirmar (textual)." },
    pedido_por: { type: "string", maxLength: 80, description: "Quién pidió el envío (si no es el mismo que confirmó)." },
    archivo_url: { type: "string", maxLength: 450, description: "Opcional: SOLO gs://rubik-bolivia-oficina/<ruta> (bucket privado). No se aceptan links externos." },
    idempotencia: IDEM,
};

/** Corre una operación de un módulo y convierte su {status, cuerpo} en resultado o error de herramienta. */
function correrModulo(falla, mod, almacenDe) {
    return async (almacen, uid, accion, args, quien) => {
        const r = await mod.atender(almacenDe(almacen), Object.assign({}, args, { accion }), quien);
        if (r.status !== 200) falla((r.cuerpo && r.cuerpo.error) || `Error ${r.status}`);
        return r.cuerpo;
    };
}

module.exports = function crear({ falla, acotar }) {
    const lic = correrModulo(falla, L, (a) => acotar(a, L.RUTAS));
    const proy = correrModulo(falla, P, (a) => acotar(a, P.RUTAS));
    const quienDe = (uid, rp) => ({ uid, rol: rp && rp.rol, nombre: rp && rp.nombre, telefono: rp && rp.telefono, via: (rp && rp.via) || "claude" });

    const envio = (canal) => async (almacen, uid, e) => {
        try { return await ENV.pedir(acotar(almacen, ENV.RUTAS), canal, e, { uid, via: "conector" }, dEnv()); }
        catch (err) { if (err && err.status) falla(err.message); throw err; }
    };
    // versión de trabajo del presupuesto (la aprobada; si no, la activa), para decirla en la respuesta
    const V = require("../agente/compartido/versiones.js");
    async function versionDeTrabajo(almacen, cid, pid) {
        if (!cid || !pid) return undefined;
        const pres = await acotar(almacen, [new RegExp(`^proyectos/${String(cid).replace(/[^A-Za-z0-9_-]/g, "")}/${String(pid).replace(/[^A-Za-z0-9_-]/g, "")}/presupuesto(/|$)`)])
            .leer(`proyectos/${cid}/${pid}/presupuesto`).catch(() => null);
        if (!pres || !pres.versiones) return { nota: "El presupuesto no tiene versiones: se trabaja con todo el presupuesto." };
        const t = V.enTrabajo(pres);
        return { version_id: t.vid, nombre: t.version ? t.version.nombre : t.vid, estado: t.version ? t.version.estado : undefined,
            nota: `Solo se licitan ítems de la versión de trabajo «${t.version ? V.etiqueta(t.version) : t.vid}» (${t.version && t.version.estado === "aprobada" ? "aprobada" : "activa, todavía sin aprobar"}). Las licitaciones de otras versiones quedan marcadas con su versión original.` };
    }
    return [
        {
            def: {
                name: "enviar_por_whatsapp",
                title: "Enviar por WhatsApp (desde el número de Kay)",
                description: "Kay envía un mensaje (y opcionalmente un archivo) por WhatsApp desde SU número. ANTES de llamarla, mostrale al usuario el número, el mensaje y el archivo y esperá su sí: va en confirmado_por y confirmacion. Queda registrado (quién lo pidió, a quién, qué, cuándo) y hay un límite de envíos por hora. Archivo: solo gs://rubik-bolivia-oficina/… El envío lo hace Kay: la respuesta es el pedido registrado (envio_id, estado pendiente).",
                inputSchema: { type: "object", properties: Object.assign({
                    numero: { type: "string", maxLength: 20, description: "WhatsApp con código de país (ej. 59170000000; 8 dígitos = Bolivia)." },
                    mensaje: { type: "string", maxLength: 4000 },
                }, CONFIRMA), required: ["numero", "mensaje", "confirmado_por", "confirmacion", "idempotencia"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            },
            correr: envio("whatsapp"),
        },
        {
            def: {
                name: "enviar_por_mail",
                title: "Enviar por mail (desde el correo de Kay)",
                description: "Kay envía un correo (y opcionalmente un archivo adjunto) desde SU cuenta de mail. ANTES de llamarla, mostrale al usuario el correo, el asunto, el mensaje y el archivo y esperá su sí: va en confirmado_por y confirmacion. Queda registrado y hay un límite de envíos por hora. Archivo: solo gs://rubik-bolivia-oficina/… El envío lo hace Kay: la respuesta es el pedido registrado (envio_id, estado pendiente).",
                inputSchema: { type: "object", properties: Object.assign({
                    correo: { type: "string", maxLength: 160 },
                    asunto: { type: "string", maxLength: 200 },
                    mensaje: { type: "string", maxLength: 4000 },
                }, CONFIRMA), required: ["correo", "asunto", "mensaje", "confirmado_por", "confirmacion", "idempotencia"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            },
            correr: envio("mail"),
        },
        {
            def: {
                name: "buscar_trabajador",
                title: "Buscar trabajador o proveedor",
                description: "Busca en la base de personal (trabajadores, contratistas y proveedores como imprentas) por nombre, empresa o especialidad {texto}. Devuelve worker_id, nombre, tipo y especialidad: usalo para crear_licitacion o cambiar_contratista.",
                inputSchema: { type: "object", properties: { texto: { type: "string", maxLength: 80 } } },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) { return lic(almacen, uid, "trabajadores", e, null); },
        },
        {
            def: {
                name: "registrar_trabajador",
                title: "Dar de alta a un trabajador o proveedor",
                description: "Da de alta a alguien en Personal (como Base de datos → Personal), para poder licitarle trabajo. PEDÍ EL SÍ DEL DUEÑO ANTES (nombre, tipo y teléfono). tipo: graficos (imprenta / empresa de gráficos), externo (contratista de mano de obra), empresa (taller de servicios), interno (planta), supervisor. El sueldo no se carga acá. Si ya existe, devuelve su worker_id (con actualizar: true cambia tipo, especialidad o teléfono).",
                inputSchema: { type: "object", properties: {
                    nombre: { type: "string", maxLength: 80 }, tipo: { type: "string", enum: ["graficos", "externo", "empresa", "interno", "supervisor"] },
                    especialidad: { type: "string", maxLength: 80 }, telefono: { type: "string", maxLength: 20, description: "WhatsApp, con código de país (591…)." },
                    actualizar: { type: "boolean" }, idempotencia: IDEM, registrado_por: REGISTRADO_POR,
                }, required: ["nombre", "tipo", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const { registrado_por, ...args } = e;
                return lic(almacen, uid, "registrar_trabajador", args, quienDe(uid, registrado_por));
            },
        },
        {
            def: {
                name: "editar_trabajador",
                title: "Editar la ficha de un trabajador o proveedor",
                description: "Edita la ficha de alguien en Personal (Base de datos → Personal): propietario (dueño de la empresa o imprenta), nombre que se muestra, tipo, especialidad, teléfono, empresa, NIT, email, dirección y nota. Solo los datos que pasás; \"\" borra uno. La clave (worker_id) no cambia, así sus licitaciones y pagos siguen igual. No toca el sueldo. Solo lo que dijo el dueño o lo que consta en un documento: no inventes datos. Buscá a la persona con buscar_trabajador (worker_id) o pasá trabajador (nombre) si hay uno solo.",
                inputSchema: { type: "object", properties: {
                    worker_id: { type: "string" }, trabajador: { type: "string", maxLength: 80, description: "Nombre (si no tenés worker_id)." },
                    propietario: { type: "string", maxLength: 120, description: "Dueño o propietario (ej. de una imprenta)." },
                    nombre: { type: "string", maxLength: 80, description: "Nombre que se muestra (la clave no cambia)." },
                    tipo: { type: "string", enum: ["graficos", "externo", "empresa", "interno", "supervisor"] },
                    especialidad: { type: "string", maxLength: 80 }, telefono: { type: "string", maxLength: 20, description: "WhatsApp, con código de país (591…)." },
                    empresa: { type: "string", maxLength: 120 }, nit: { type: "string", maxLength: 20 }, email: { type: "string", maxLength: 120 },
                    direccion: { type: "string", maxLength: 200 }, nota: { type: "string", maxLength: 500 },
                    idempotencia: IDEM, registrado_por: REGISTRADO_POR,
                }, required: ["idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const { registrado_por, ...args } = e;
                return lic(almacen, uid, "editar_trabajador", args, quienDe(uid, registrado_por));
            },
        },
        {
            def: {
                name: "crear_licitacion",
                title: "Crear una licitación",
                description: "Crea una licitación (encargo a un trabajador o proveedor de la base) con la misma lógica que la pantalla de Licitaciones: copia para el trabajador, responsable en los ítems del presupuesto si queda aprobada, historial. PEDÍ EL SÍ DEL DUEÑO ANTES (a quién, qué y por cuánto). alcance: renglones {item?: índice del ítem del presupuesto (ver_presupuesto), descripcion?, detalle? (descripción larga para la ficha del PDF), cant?, und?, monto}; el total es la suma de los montos. estado: enviado (propuesta al trabajador, por defecto) o aprobado (adjudicación directa). tipo: mano_de_obra (por defecto), grafico (imprenta), llave_en_mano, supervision. Trabajador por worker_id (buscar_trabajador) o por nombre si hay uno solo que coincide. Si el presupuesto tiene versiones, solo se licitan ítems de la versión de trabajo (la aprobada; si no, la activa): los índices de otra versión se rechazan, y la licitación queda marcada con esa versión (version_id, version_nombre).",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, pid: { type: "string" },
                    worker_id: { type: "string" }, trabajador: { type: "string", maxLength: 80, description: "Nombre (si no tenés worker_id)." },
                    alcance: { type: "array", minItems: 1, maxItems: 60, items: { type: "object", properties: {
                        item: { type: "integer", minimum: 0 }, descripcion: { type: "string", maxLength: 200 }, detalle: { type: "string", maxLength: 1500, description: "Descripción larga del trabajo (medidas, materiales, cómo se hace): sale en la ficha del ítem en el PDF." }, cant: { type: "number", minimum: 0.0001 },
                        und: { type: "string", maxLength: 20 }, monto: { type: "number", minimum: 0.01 } }, required: ["monto"] } },
                    tipo: { type: "string", enum: ["mano_de_obra", "grafico", "llave_en_mano", "supervision"] },
                    estado: { type: "string", enum: ["enviado", "aprobado"] },
                    periodo: { type: "string", description: "Mes de planilla AAAA-MM (por defecto el actual)." },
                    nota: { type: "string", maxLength: 500 },
                    idempotencia: IDEM, registrado_por: REGISTRADO_POR,
                }, required: ["cid", "pid", "alcance", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const { registrado_por, ...args } = e;
                const r = await lic(almacen, uid, "crear", args, quienDe(uid, registrado_por));
                return Object.assign({ version_de_trabajo: await versionDeTrabajo(almacen, e.cid, e.pid) }, r);
            },
        },
        {
            def: {
                name: "cambiar_estado_proyecto",
                title: "Cambiar la etapa de un proyecto",
                description: "Cambia la etapa (estado) de un proyecto con historial antes → después, como el panel del proyecto. PEDÍ EL SÍ DEL DUEÑO ANTES. Etapas: " + E.ESTADOS.join(", ") + ".",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, pid: { type: "string" }, estado: { type: "string", enum: E.ESTADOS },
                    motivo: { type: "string", maxLength: 300 }, idempotencia: IDEM, registrado_por: REGISTRADO_POR,
                }, required: ["cid", "pid", "estado", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const { registrado_por, ...args } = e;
                return proy(almacen, uid, "cambiar_estado", args, quienDe(uid, registrado_por));
            },
        },
        {
            def: {
                name: "cambiar_monto_cierre",
                title: "Cambiar el monto de cierre de un proyecto",
                description: "Fija el monto de venta CERRADO con el cliente (reemplaza al presupuesto en las finanzas del proyecto; los extras del cliente se suman aparte), con historial antes → después, como el panel del proyecto. quitar: true vuelve al presupuesto. PEDÍ EL SÍ DEL DUEÑO ANTES, diciéndole el monto actual y el nuevo.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, pid: { type: "string" }, monto: { type: "number", minimum: 0.01 }, quitar: { type: "boolean" },
                    motivo: { type: "string", maxLength: 300 }, idempotencia: IDEM, registrado_por: REGISTRADO_POR,
                }, required: ["cid", "pid", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const { registrado_por, ...args } = e;
                return proy(almacen, uid, "cambiar_monto_cierre", args, quienDe(uid, registrado_por));
            },
        },
        {
            def: {
                name: "listar_licitaciones",
                title: "Listar licitaciones",
                description: "Licitaciones (mano de obra, gráficos, supervisión) de un proyecto {cid, pid}, o de todos los proyectos buscando por trabajador {texto}. Por cada una: trabajador, estado, contrato (precio final si está aprobada; si no, el propuesto), extras, pagado, saldo y la versión del presupuesto sobre la que se hizo (version_nombre; las de una versión anterior a la aprobada quedan con su versión original). Usalo antes de modificar_licitacion para tener cid, pid y lid.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, pid: { type: "string" },
                    texto: { type: "string", maxLength: 60, description: "Parte del nombre del trabajador (obligatorio sin cid/pid)." },
                } },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                const r = await lic(almacen, uid, "listar", e, null);
                return e.cid && e.pid ? Object.assign({ version_de_trabajo: await versionDeTrabajo(almacen, e.cid, e.pid) }, r) : r;
            },
        },
        {
            def: {
                name: "ver_licitacion",
                title: "Ver el detalle de una licitación",
                description: "Una licitación {cid, pid, lid} con sus ítems (tareas: clave, nombre, cantidad, unidad, precio, subtotal), sus extras (clave, descripción, monto) y sus pagos (clave, fecha, monto, tipo, medio, nro, comprobante). Usalo antes de cambiar_item, quitar_item o anular_extra.",
                inputSchema: { type: "object", properties: { cid: { type: "string" }, pid: { type: "string" }, lid: { type: "string" } }, required: ["cid", "pid", "lid"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) { return lic(almacen, uid, "ver", e, null); },
        },
        {
            def: {
                name: "modificar_licitacion",
                title: "Modificar una licitación",
                description: "Cambia una licitación con la misma lógica que la pantalla de Licitaciones (copia del trabajador, responsables en el presupuesto, historial antes → después). PEDÍ EL SÍ DEL DUEÑO ANTES, diciendo qué vas a cambiar y los montos. Operaciones: "
                    + "ÍTEMS (lo que el trabajador ve en su propuesta; usá ver_licitacion para las claves): agregar_items {alcance: [{item?: índice del presupuesto, descripcion?, detalle?, cant?, und?, monto}]} (sumar trabajo al contrato COMO ÍTEMS, no como extra) · cambiar_item {tarea, monto, cant?, descripcion?, detalle?, item?} (precio de un ítem por trabajador; detalle = descripción larga para la ficha del PDF; item = vincular un trabajo suelto a un ítem del presupuesto para que salga con su ficha de Producción) · quitar_item {tarea, motivo}; el contrato se ajusta por diferencia · "
                    + "cambiar_monto {monto, motivo?} (solo el total; si está aprobada cambia el precio final, si no, el propuesto) · cambiar_contratista {worker_id} · aprobar {precio_final?} · contra_oferta {precio} · terminar · registrar_pago {monto, fecha?, concepto?, tipo?: pago|adelanto|descuento_compra, pagado_con?: {medio: transferencia|qr|efectivo|caja_chica|otro, persona?}, nro? (transacción: si ya está, no se repite), foto? (comprobante)} — SOLO mano de obra: la plata para compras va en la rendición (registrar_fondo_rendicion) · completar_pago {pago, nro?, tipo?, pagado_con?, concepto?} (corrige datos de un pago, no el monto) · anular_pago {pago, motivo} · "
                    + "agregar_extra {monto, descripcion, fecha?} (algo aparte del alcance, que no va como ítem) · anular_extra {extra, motivo} · anular {motivo} (la quita; la copia queda en el historial). No toca gasto_total.",
                inputSchema: { type: "object", properties: {
                    cid: { type: "string" }, pid: { type: "string" }, lid: { type: "string", description: "Id de la licitación (de listar_licitaciones)." },
                    operacion: { type: "string", enum: ["agregar_items", "cambiar_item", "quitar_item", "cambiar_monto", "cambiar_contratista", "aprobar", "contra_oferta", "terminar", "registrar_pago", "completar_pago", "anular_pago", "agregar_extra", "anular_extra", "anular"] },
                    alcance: { type: "array", maxItems: 30, items: { type: "object", properties: { item: { type: "integer", minimum: 0 }, descripcion: { type: "string", maxLength: 200 }, detalle: { type: "string", maxLength: 1500, description: "Descripción larga del trabajo (medidas, materiales, cómo se hace): sale en la ficha del ítem en el PDF." },
                        cant: { type: "number", minimum: 0.0001 }, und: { type: "string", maxLength: 20 }, monto: { type: "number", minimum: 0.01 } }, required: ["monto"] } },
                    tarea: { type: "string", description: "Clave de la tarea (ítem) en la licitación, de ver_licitacion." }, extra: { type: "string", description: "Clave del extra, de ver_licitacion." },
                    cant: { type: "number", minimum: 0.0001 }, item: { type: "integer", minimum: 0, description: "cambiar_item: índice del ítem del presupuesto al que se vincula el trabajo." },
                    detalle: { type: "string", maxLength: 1500 },
                    monto: { type: "number", minimum: 0.01 }, precio: { type: "number", minimum: 0.01 }, precio_final: { type: "number", minimum: 0.01 },
                    worker_id: { type: "string" }, motivo: { type: "string", maxLength: 300 }, fecha: { type: "string", description: "AAAA-MM-DD" },
                    concepto: { type: "string", maxLength: 200 }, descripcion: { type: "string", maxLength: 300 }, pago: { type: "string" },
                    tipo: { type: "string", enum: ["pago", "adelanto", "descuento_compra", "descuento_rendicion"] },
                    nro: { type: "string", maxLength: 60, description: "registrar_pago / completar_pago: número de transacción o comprobante." },
                    foto: { type: "object", properties: { datos_base64: { type: "string" }, mime: { type: "string" } }, required: ["datos_base64"], description: "registrar_pago: foto (o PDF) del comprobante, opcional (como registrar_compra). Si no, después con adjuntar_comprobante tipo pago." },
                    pagado_con: { type: "object", properties: { medio: { type: "string", enum: ["transferencia", "qr", "efectivo", "caja_chica", "otro"] }, persona: { type: "string", maxLength: 80 } } },
                    idempotencia: IDEM, registrado_por: REGISTRADO_POR,
                }, required: ["cid", "pid", "lid", "operacion", "idempotencia", "registrado_por"] },
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
            },
            async correr(almacen, uid, e) {
                const { operacion, registrado_por, ...args } = e;
                return lic(almacen, uid, operacion, args, quienDe(uid, registrado_por));
            },
        },
    ];
};
