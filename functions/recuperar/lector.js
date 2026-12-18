/**
 * Lee un comprobante (foto o PDF) con Claude (modelo rápido, el más barato con visión) y devuelve los datos para cruzar.
 * Una llamada por archivo; la misma foto no se vuelve a leer (recuperar_sha). Costo aprox.: centavos de Bs por foto.
 */
const { llamarClaudeDetalle, MODELO_RAPIDO } = require("../claude");

const SISTEMA = `Leés comprobantes de pago de una empresa boliviana (taller Rubik): capturas de QR o transferencias bancarias,
facturas, recibos, notas de venta y proformas. Respondé SOLO un objeto JSON, sin texto alrededor:
{"es_comprobante": true|false, "tipo": "qr"|"transferencia"|"factura"|"recibo"|"nota_venta"|"proforma"|"otro",
 "monto": número en Bs (el total pagado), "fecha": "AAAA-MM-DD", "hora": "HH:MM",
 "nro_transaccion": "solo dígitos, si es un pago bancario", "nro_factura": "número de factura o nota", "nit": "NIT del emisor",
 "emisor": "quién emite o vende (o el banco)", "beneficiario": "a quién se le pagó (nombre del destinatario del QR o la transferencia)",
 "detalle": "una línea: qué se compró o el concepto"}
es_comprobante=false si es una foto de obra, un plano, una persona, un sticker o algo que no prueba un pago.
Si un dato no se ve, ponelo en null. No inventes. Las fechas bolivianas vienen como DD/MM/AAAA.
Respondé directo con el JSON: sin explicar, sin pensar en voz alta, "detalle" en menos de 15 palabras.`;

function lectorClaude(anthropicKey) {
    return async (buf, mime, origen) => {
        const bloque = mime === "application/pdf"
            ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } }
            : { type: "image", source: { type: "base64", media_type: mime, data: buf.toString("base64") } };
        const pista = [origen && origen.fecha ? `Enviado por WhatsApp el ${origen.fecha}${origen.hora ? " " + origen.hora : ""}.` : "",
            origen && origen.texto ? `Texto que lo acompañaba: "${origen.texto}".` : ""].filter(Boolean).join(" ");
        const r = await llamarClaudeDetalle(anthropicKey, [{ role: "user", content: [bloque, { type: "text", text: pista || "Leé este archivo." }] }],
            SISTEMA, 3000, MODELO_RAPIDO);
        const t = String(r.texto || "");
        const i = t.indexOf("{"), j = t.lastIndexOf("}");
        if (i < 0 || j < i) throw new Error("La IA no devolvió datos.");
        return JSON.parse(t.slice(i, j + 1));
    };
}

const REGLAS = `Ordenás comprobantes de pago de Rubik (taller boliviano de stands y letreros) que el dueño mandó por WhatsApp.
Para UN comprobante ya leído decidís qué hacer. Respondé SOLO un objeto JSON, sin texto alrededor:
- Si uno de los CANDIDATOS es ese mismo gasto ya cargado: {"accion":"pegar","candidato":<índice>,"por_que":"..."}
- Si no está cargado y es un pago a un trabajador con licitación (mano de obra): {"accion":"registrar_pago","cid":"..","pid":"..","lid":"..","concepto":"Anticipo / A cuenta / Pago ...","por_que":"..."}
- Si no está cargado y es una compra de materiales o servicios para un proyecto: {"accion":"registrar_compra","cid":"..","pid":"..","proveedor":"nombre","nota":"qué se compró","por_que":"..."}
- Si es un gasto del taller sin proyecto: {"accion":"registrar_compra","categoria":"<una de las categorías>","proveedor":"..","nota":"..","por_que":"..."}
- Si no hay forma de saberlo con seguridad: {"accion":"nada","por_que":"..."}
Pistas: el texto que el dueño escribió con la foto suele nombrar el proyecto o la marca ("michelob", "pepsi", "yambal"); la fecha
del pago tiene que caer cuando el proyecto estaba vivo; el beneficiario de un QR puede ser el trabajador de una licitación.
Usá SOLO cid/pid/lid de las listas. Ante la duda entre dos opciones, "nada". "por_que" en menos de 20 palabras.`;

/** Decide qué hacer con un comprobante con dudas o sin registro. El contexto (proyectos y licitaciones) va en el system: se cachea. */
function proponerClaude(anthropicKey) {
    return async (c) => {
        const sistema = REGLAS + "\n\nPROYECTOS (cid|pid|nombre|cliente|estado):\n"
            + c.proyectos.map((p) => [p.cid, p.pid, p.nombre, p.cliente, p.estado].join("|")).join("\n")
            + "\n\nLICITACIONES (cid|pid|lid|proyecto|trabajador|estado):\n"
            + c.licitaciones.map((l) => [l.cid, l.pid, l.lid, l.proyecto, l.trabajador, l.estado].join("|")).join("\n")
            + "\n\nCATEGORÍAS: " + c.categorias.join(", ");
        const pedido = {
            comprobante: c.lectura,
            whatsapp: { fecha: c.origen.fecha || null, hora: c.origen.hora || null, texto_del_dueno: c.origen.texto || null, archivo: c.origen.nombre || null },
            candidatos: c.candidatos.map((k, i) => ({ indice: i, tipo: k.destino.tipo, monto: k.monto, fecha: k.fecha, quien: k.quien, proyecto: k.proyecto,
                detalle: k.detalle, coincide_en: k.motivos })),
        };
        const r = await llamarClaudeDetalle(anthropicKey, [{ role: "user", content: JSON.stringify(pedido) }], sistema, 2000, MODELO_RAPIDO);
        const t = String(r.texto || "");
        const i = t.indexOf("{"), j = t.lastIndexOf("}");
        if (i < 0 || j < i) throw new Error("La IA no devolvió una decisión.");
        return JSON.parse(t.slice(i, j + 1));
    };
}

module.exports = { lectorClaude, proponerClaude };
