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

module.exports = { lectorClaude };
