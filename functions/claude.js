/**
 * claude.js — llamadas de texto y visión a Claude con el SDK oficial (@anthropic-ai/sdk).
 *
 * Modelos (dic-2026, optimizado por costo):
 *   - claude-haiku-5-5  (por defecto, effort low): clasificar, extraer, resumir, OCR/visión, chats simples.
 *   - claude-sonnet-5-5 (modo avanzado, effort medium): cotizaciones/APU complejos. Con fallbacks del servidor
 *     por rechazo (beta server-side-fallback-2026-07-01, fallbacks "default").
 * Sin temperature/top_p (dan 400 en los modelos 5.5) ni prefill. El system se cachea con cache_control.
 * Los reintentos de errores transitorios (429, 5xx, red) los hace el SDK.
 */
const Anthropic = require("@anthropic-ai/sdk");

const MODELO_RAPIDO = "claude-haiku-5-5";
const MODELO_AVANZADO = "claude-sonnet-5-5";
const MODELOS_CON_FALLBACK = [MODELO_AVANZADO];

/** Claude rechazó el pedido (stop_reason "refusal"): no es un error de API, no se reintenta ni cae a Gemini. */
class RechazoClaude extends Error {
    constructor(detalles) {
        const cat = detalles && detalles.category ? ` (${detalles.category})` : "";
        super(`Claude rechazó el pedido${cat}`);
        this.name = "RechazoClaude";
        this.detalles = detalles || null;
    }
}

const clientes = new Map();
function cliente(apiKey) {
    if (!clientes.has(apiKey)) {
        clientes.set(apiKey, new Anthropic({ apiKey, maxRetries: 3, timeout: 3 * 60 * 1000 }));
    }
    return clientes.get(apiKey);
}

/**
 * Llamada completa. Devuelve { texto, stopReason, usage, modelo }. Tira RechazoClaude si el modelo rechaza,
 * o el error del SDK (Anthropic.APIError y subclases) si la API falla después de los reintentos.
 * opciones: { effort, timeout (ms), maxRetries } (los dos últimos pisan los del cliente para esta llamada)
 */
async function llamarClaudeDetalle(anthropicKey, messages, systemText, maxTokens, model, opciones) {
    const modelo = model || MODELO_RAPIDO;
    const avanzado = modelo === MODELO_AVANZADO;
    const params = {
        model: modelo,
        max_tokens: Math.min(maxTokens || 4096, 16000),
        output_config: { effort: (opciones && opciones.effort) || (avanzado ? "medium" : "low") },
        messages,
    };
    // Prompt caching del system (se reutiliza 5 min; las lecturas cuestan el 10%)
    if (systemText) {
        params.system = [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }];
    }

    const c = cliente(anthropicKey);
    const porLlamada = {};
    if (opciones && opciones.timeout) porLlamada.timeout = opciones.timeout;
    if (opciones && opciones.maxRetries != null) porLlamada.maxRetries = opciones.maxRetries;
    let resp;
    if (MODELOS_CON_FALLBACK.includes(modelo)) {
        resp = await c.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }, porLlamada);
    } else {
        resp = await c.messages.create(params, porLlamada);
    }

    if (resp.stop_reason === "refusal") throw new RechazoClaude(resp.stop_details);
    // Solo bloques de texto (los de thinking llegan vacíos y se ignoran)
    const texto = (resp.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const u = resp.usage || {};
    console.log(`[claude] ${resp.model || modelo} stop=${resp.stop_reason} in=${u.input_tokens} out=${u.output_tokens} ` +
        `cache_leida=${u.cache_read_input_tokens || 0} cache_escrita=${u.cache_creation_input_tokens || 0}`);
    return { texto, stopReason: resp.stop_reason, usage: u, modelo: resp.model || modelo };
}

/** Misma firma de siempre: devuelve solo el texto. */
async function llamarClaude(anthropicKey, messages, systemText, maxTokens, model) {
    const r = await llamarClaudeDetalle(anthropicKey, messages, systemText, maxTokens, model);
    return r.texto;
}

// ── Conversión de formatos Gemini → Claude ───────────────────────────────────

/** Partes de Gemini → bloques de contenido de Claude (sin bloques de texto vacíos, que dan 400). */
function geminiPartsToClaudeContent(parts) {
    const out = [];
    (parts || []).forEach((p) => {
        if (!p || p.thought) return;
        if (p.text !== undefined) {
            if (String(p.text).trim()) out.push({ type: "text", text: String(p.text) });
            return;
        }
        const inline = p.inlineData || p.inline_data;
        if (inline) {
            const mime = inline.mimeType || inline.mime_type || "image/jpeg";
            if (mime === "application/pdf") {
                out.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: inline.data } });
            } else {
                out.push({ type: "image", source: { type: "base64", media_type: mime, data: inline.data } });
            }
            return;
        }
        out.push({ type: "text", text: JSON.stringify(p) });
    });
    return out;
}

/** systemInstruction de Gemini (string, {parts} o {text}) → texto, o null. */
function textoDeSystemInstruction(si) {
    if (!si) return null;
    if (typeof si === "string") return si;
    if (Array.isArray(si.parts)) return si.parts.map((p) => p.text || "").join("\n");
    if (typeof si.text === "string") return si.text;
    return null;
}

/** Cuerpo del proxy (contents | parts | prompt/text [+ image]) → messages de Claude. */
function mensajesDesdeCuerpo(body) {
    let messages;
    if (body.contents) {
        const contents = typeof body.contents === "string"
            ? [{ role: "user", parts: [{ text: body.contents }] }]
            : body.contents;
        messages = contents.map((c) => ({
            role: c.role === "model" || c.role === "assistant" ? "assistant" : "user",
            content: geminiPartsToClaudeContent(c.parts || []),
        })).filter((m) => m.content.length);
    } else if (Array.isArray(body.parts)) {
        messages = [{ role: "user", content: geminiPartsToClaudeContent(body.parts) }];
    } else if (typeof body.prompt === "string" || typeof body.text === "string") {
        const content = [];
        if (body.image) {
            // Acepta string base64 puro O objeto { data, mimeType }
            const imgData = typeof body.image === "string" ? body.image : body.image?.data;
            const imgMime = (typeof body.image === "object" && body.image?.mimeType) ? body.image.mimeType : "image/jpeg";
            if (imgData) {
                content.push({ type: "image", source: { type: "base64", media_type: imgMime, data: imgData } });
            }
        }
        content.push({ type: "text", text: body.prompt || body.text });
        messages = [{ role: "user", content }];
    } else {
        throw new Error("El body debe contener 'contents', 'parts', 'prompt' o 'text'");
    }
    // Los modelos 5.5 no aceptan prefill: la conversación debe empezar y terminar en el usuario
    while (messages.length && messages[0].role !== "user") messages.shift();
    while (messages.length && messages[messages.length - 1].role !== "user") messages.pop();
    if (!messages.length) throw new Error("No hay mensaje del usuario para enviar");
    return messages;
}

/** Instrucción de formato JSON a partir del generationConfig de Gemini (responseMimeType / responseSchema). */
function instruccionJSON(generationConfig) {
    const gc = generationConfig || {};
    if (gc.responseMimeType !== "application/json" && !gc.responseSchema) return "";
    let t = "\n\nFORMATO DE SALIDA: respondé SOLO con JSON válido, sin texto antes ni después y sin bloques ```.";
    if (gc.responseSchema) t += "\nEsquema JSON que debe cumplir la respuesta:\n" + JSON.stringify(gc.responseSchema);
    return t;
}

/** Quita los ``` que a veces envuelven un JSON. */
function limpiarJSON(texto) {
    const m = String(texto || "").trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return m ? m[1] : texto;
}

/** Respuesta de Claude → forma REST de Gemini, para que el frontend la lea sin cambios. */
function respuestaFormatoGemini(r) {
    const fin = r.stopReason === "max_tokens" ? "MAX_TOKENS" : "STOP";
    const u = r.usage || {};
    const entrada = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    return {
        candidates: [{ content: { parts: [{ text: r.texto }], role: "model" }, finishReason: fin }],
        promptFeedback: null,
        usageMetadata: { promptTokenCount: entrada, candidatesTokenCount: u.output_tokens || 0, totalTokenCount: entrada + (u.output_tokens || 0) },
        modelVersion: r.modelo,
    };
}

/** Rechazo de Claude en forma Gemini (igual que un bloqueo de seguridad de Gemini). */
function rechazoFormatoGemini() {
    return {
        candidates: [{ content: { parts: [{ text: "" }], role: "model" }, finishReason: "SAFETY" }],
        promptFeedback: null,
    };
}

module.exports = {
    Anthropic,
    MODELO_RAPIDO,
    MODELO_AVANZADO,
    RechazoClaude,
    llamarClaude,
    llamarClaudeDetalle,
    geminiPartsToClaudeContent,
    textoDeSystemInstruction,
    mensajesDesdeCuerpo,
    instruccionJSON,
    limpiarJSON,
    respuestaFormatoGemini,
    rechazoFormatoGemini,
};
