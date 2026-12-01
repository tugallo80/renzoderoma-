// Deploy forzado: 2026-07-25
/**
 * Cloud Functions — Rubik OS
 * VERSION TAG: rubik-2026-07-08-v3
 *
 * Migrado a firebase-functions v2 (Gen 2 / Cloud Run).
 *
 * Arquitectura de IA:
 *   - Texto / presupuesto / cotización → Claude (Anthropic)
 *   - Ingesta base de datos (materiales, APU, MO) → Claude
 *   - Generación de renders: Claude optimiza el prompt → Gemini genera la imagen
 *   - WhatsApp bot → Gemini
 *
 * El frontend llama a las funciones a través de Firebase Hosting rewrites:
 *   /api/gemini    -> geminiProxy
 *   /api/ingesta   -> procesarIngestaIA
 *   /api/whatsapp  -> whatsappWebhook
 *   /api/imagen    -> proxyImagen
 */

const { onRequest } = require("firebase-functions/v2/https");
const { onValueCreated } = require("firebase-functions/v2/database");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

admin.initializeApp();
const { esHub } = require("./acceso");

// ── Mail module (Zoho IMAP/SMTP) ──────────────────────────────────────────────
const mail = require("./mail");
exports.mailFolders = mail.mailFolders;
exports.mailInbox   = mail.mailInbox;
exports.mailMessage = mail.mailMessage;
exports.mailSend    = mail.mailSend;

// ── API de Kay (nexo con la app personal, ver docs/integracion-kay-trabajo.md) ─
exports.kayApi = require("./kay-api").kayApi;

// Secrets gestionados por Firebase Secret Manager
const GEMINI_API_KEY        = defineSecret("GEMINI_API_KEY");
const ANTHROPIC_API_KEY     = defineSecret("ANTHROPIC_API_KEY");
const WHATSAPP_TOKEN        = defineSecret("WHATSAPP_TOKEN");
const WHATSAPP_VERIFY_TOKEN = defineSecret("WHATSAPP_VERIFY_TOKEN");
const ADMIN_IMPORT_KEY      = defineSecret("ADMIN_IMPORT_KEY");

const ALLOWED_ORIGINS = new Set([
    "https://rubikbolivia.com",
    "https://www.rubikbolivia.com",
    "https://rubik-bolivia.web.app",
    "https://rubik-bolivia.firebaseapp.com",
    "http://localhost:5000",
    "http://127.0.0.1:5000",
]);

function applyCors(req, res) {
    const origin = req.headers.origin || "";
    if (ALLOWED_ORIGINS.has(origin)) {
        res.set("Access-Control-Allow-Origin", origin);
        res.set("Vary", "Origin");
    }
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.set("Access-Control-Max-Age", "3600");
}

async function requireAuth(req, res) {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) {
        res.status(401).json({ error: "Falta header Authorization: Bearer <id_token>" });
        return null;
    }
    const idToken = header.substring("Bearer ".length).trim();
    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        if (!(await esHub(decoded.uid))) {
            res.status(403).json({ error: "Usuario sin acceso" });
            return null;
        }
        return decoded;
    } catch (e) {
        console.warn("Token rechazado:", e.message);
        res.status(401).json({ error: "ID token inválido o expirado" });
        return null;
    }
}

// ── Agente IA cotizador (docs/sesiones/04-agente-ia.md) ───────────────────────
const agente = require("./agente");
// Módulo de socio (Sociedad Rubik × Strativa): estas APIs aceptan también a los socios, SOLO dentro de la sociedad
// (functions/sociedad/acceso.js: qué acciones y sobre qué clientes). El dueño sigue igual.
const { requireAuthModulo, REGLAS: REGLAS_SOCIEDAD } = require("./sociedad/acceso");
exports.agenteApi   = agente.crearApi({ requireAuth: requireAuthModulo(REGLAS_SOCIEDAD.agente), applyCors });
exports.agenteTurno = agente.crearTrigger({ ANTHROPIC_API_KEY });

// ── Requerimientos: lo que pidió el cliente, sin IA (docs/sesiones/06-render-requerimiento.md) ──
exports.requerimientoApi = require("./requerimientos").crearApi({ requireAuth: requireAuthModulo(REGLAS_SOCIEDAD.requerimientos), applyCors });

// ── Compras: una sola regla para compras y facturas de compra (docs/sesiones/07-compras.md) ──
exports.comprasApi = require("./compras").crearApi({ requireAuth: requireAuthModulo(REGLAS_SOCIEDAD.compras), applyCors });
// Licitaciones: una sola lógica en el servidor para la app, Kay y Claude (docs/sesiones/08-operaciones-kay.md)
exports.licitacionesApi = require("./licitaciones").crearApi({ requireAuth: requireAuthModulo(REGLAS_SOCIEDAD.licitaciones), applyCors });
// Finanzas del proyecto: una sola fórmula de gasto, cobrado y utilidad (Sesión 9, Lote 2)
exports.proyectosApi = require("./proyectos").crearApi({ requireAuth: requireAuthModulo(REGLAS_SOCIEDAD.proyectos), applyCors });
// Sociedad Rubik × Strativa: espacio propio, el dueño ve todo y los socios solo la sociedad (functions/sociedad)
exports.sociedadApi = require("./sociedad").crearApi({ applyCors });
exports.cobrosApi = require("./cobros").crearApi({ requireAuth, applyCors });
exports.rendicionesApi = require("./rendiciones").crearApi({ requireAuth, applyCors });
exports.rendirLink = require("./rendiciones/link").crearApi({ applyCors });   // mini app sin login (rendir.html)

// ── Conector MCP "Rubik" para claude.ai (docs/sesiones/05-rubik-agente-app.md) ─
// OAuth con Firebase Auth + lista blanca hub; las cotizaciones las hace Claude con la suscripción del dueño.
exports.rubikMcp = require("./mcp").crearFuncion({ admin, esHub });
// Render con Gemini para los Requerimientos (sesión 6): cola /render_cola → renderTurno (secreto de Gemini, 300 s)
exports.renderTurno = require("./render").crearTrigger({ GEMINI_API_KEY, esHub });
// Páginas de los PDF de los requerimientos como imágenes + texto, para que Claude lea los planos (functions/pdf)
exports.pdfPaginas = require("./pdf").crearTrigger();

// ── Claude helpers ────────────────────────────────────────────────────────────

/** Convierte partes de formato Gemini a bloques de contenido de Claude */
function geminiPartsToClaudeContent(parts) {
    return parts.map(p => {
        if (p.text !== undefined) return { type: "text", text: p.text };
        const inline = p.inlineData || p.inline_data;
        if (inline) {
            const mime = inline.mimeType || inline.mime_type || "image/jpeg";
            if (mime === "application/pdf") {
                return { type: "document", source: { type: "base64", media_type: "application/pdf", data: inline.data } };
            }
            return { type: "image", source: { type: "base64", media_type: mime, data: inline.data } };
        }
        return { type: "text", text: JSON.stringify(p) };
    });
}

/** Llama a Claude API con retry para errores transitorios (529 overloaded, 503, 502).
 *  Usa prompt caching en el system prompt para reducir costos ~80% en requests repetidos. */
async function llamarClaude(anthropicKey, messages, systemText, maxTokens, model) {
    const body = {
        model: model || "claude-haiku-4-5-20251001",
        max_tokens: Math.min(maxTokens || 4096, 16000),
        messages,
    };
    // Prompt caching: cachea el system prompt (se reutiliza por 5 min, costo 10% en hits)
    if (systemText) {
        body.system = [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }];
    }

    const reqHeaders = {
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31",
        "Content-Type": "application/json",
    };
    const reqBodyStr = JSON.stringify(body);

    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 3000 * attempt));
        let res;
        const ctrl = new AbortController();
        const tId = setTimeout(() => ctrl.abort(), 120000);
        try {
            res = await fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: reqHeaders,
                body: reqBodyStr,
                signal: ctrl.signal,
            });
            clearTimeout(tId);
        } catch (netErr) {
            clearTimeout(tId);
            lastErr = netErr;
            console.warn(`[llamarClaude] error intento ${attempt + 1}:`, netErr.message);
            continue;
        }
        // Retry en errores transitorios de Anthropic
        if (res.status === 529 || res.status === 503 || res.status === 502) {
            lastErr = new Error(`Claude API transitorio ${res.status} (intento ${attempt + 1})`);
            console.warn(`[llamarClaude]`, lastErr.message);
            continue;
        }
        const data = await res.json();
        if (!res.ok) {
            throw new Error(`Claude API ${res.status}: ${data?.error?.message || JSON.stringify(data)}`);
        }
        return data.content?.find(b => b.type === "text")?.text || "";
    }
    throw lastErr || new Error("Claude API: sin respuesta tras 3 intentos");
}

/**
 * Claude optimiza el prompt antes de enviarlo a Gemini para generación de imagen.
 * Recibe la descripción del usuario (y opcionalmente imagen de referencia)
 * y devuelve un prompt técnico detallado en inglés para los modelos de Gemini.
 */
async function claudeOptimizarPromptImagen(anthropicKey, descripcion, referenceImageData, referenceImageMime) {
    const content = [];
    if (referenceImageData) {
        content.push({
            type: "image",
            source: { type: "base64", media_type: referenceImageMime || "image/jpeg", data: referenceImageData },
        });
    }
    content.push({
        type: "text",
        text: `You are an expert at writing image generation prompts for photorealistic renders of signage, advertising, and branding installations in Latin America.

Based on the client's description${referenceImageData ? " and the reference image provided" : ""}, write a detailed image generation prompt in English.

Requirements:
- Photorealistic render quality, professional photography style
- Specify exact lighting (time of day, direction, intensity)
- Describe materials and textures in detail
- Include camera angle and perspective
- Specify Bolivian/Latin American urban or commercial context
- Include color palette details
- Maximum 300 words
- Return ONLY the prompt text, no explanations or preamble

Client description: ${descripcion}`,
    });

    try {
        const refined = await llamarClaude(anthropicKey, [{ role: "user", content }], null, 600);
        return refined.trim();
    } catch (e) {
        console.warn("Claude prompt refinement failed, using original:", e.message);
        return descripcion;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Credencial Gemini Live — devuelve la API key a usuarios autenticados.
// El WebSocket de Gemini Live no se puede proxy por Cloud Functions HTTP,
// así que el cliente lo conecta directo con la key obtenida aquí.
// ─────────────────────────────────────────────────────────────────────────────
exports.geminiLiveKey = onRequest({
    secrets: [GEMINI_API_KEY],
    timeoutSeconds: 10,
    memory: "128MiB",
    region: "us-central1",
    invoker: "public",
    cors: false,
}, async (req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    const decoded = await requireAuth(req, res);
    if (!decoded) return;
    return res.status(200).json({ key: GEMINI_API_KEY.value() });
});

// ── Opciones de funciones ─────────────────────────────────────────────────────

// procesarIngestaIA: Claude (base de datos — materiales, APU, mano de obra)
const HTTP_OPTS = {
    secrets: [ANTHROPIC_API_KEY],
    timeoutSeconds: 540,
    memory: "2GiB",
    cpu: 1,
    concurrency: 1,
    region: "us-central1",
    invoker: "public",
    cors: false,
};

// geminiProxy: Claude para texto + Claude→Gemini para imágenes
const GEMINI_PROXY_OPTS = {
    secrets: [GEMINI_API_KEY, ANTHROPIC_API_KEY],
    timeoutSeconds: 540,
    memory: "2GiB",
    cpu: 1,
    concurrency: 4,
    minInstances: 1,
    region: "us-central1",
    invoker: "public",
    cors: false,
};

// ============================================================================
// PROXY GENÉRICO — texto via Claude, imágenes via Claude→Gemini
// ============================================================================
exports.geminiProxy = onRequest(GEMINI_PROXY_OPTS, async (req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Método no permitido" });
    }

    const decoded = await requireAuth(req, res);
    if (!decoded) return;

    try {
        const body = req.body || {};
        const geminiKey    = GEMINI_API_KEY.value();
        const anthropicKey = ANTHROPIC_API_KEY.value();

        // ── Generación de imagen — Claude optimiza el prompt → Gemini genera ──
        if (body.generateImage) {
            const userDescription = body.prompt || body.text || "imagen profesional corporativa";
            const errors = [];

            // Claude refina el prompt antes de enviarlo a Gemini
            const imgPrompt = await claudeOptimizarPromptImagen(
                anthropicKey,
                userDescription,
                body.referenceImage?.data,
                body.referenceImage?.mimeType
            );
            console.log("Claude→Gemini optimized prompt:", imgPrompt.slice(0, 200));

            // Parts para Gemini (incluye imágenes de referencia si las hay)
            const userParts = [];
            if (body.referenceImage?.data) {
                userParts.push({ inlineData: { data: body.referenceImage.data, mimeType: body.referenceImage.mimeType || "image/jpeg" } });
            }
            if (body.volumetryImage?.data) {
                userParts.push({ inlineData: { data: body.volumetryImage.data, mimeType: body.volumetryImage.mimeType || "image/jpeg" } });
            }
            if (Array.isArray(body.detalleImages)) {
                body.detalleImages.forEach(img => {
                    if (img?.data) userParts.push({ inlineData: { data: img.data, mimeType: img.mimeType || "image/jpeg" } });
                });
            }
            userParts.push({ text: imgPrompt });

            // ── 1. Descubrir modelos disponibles via ListModels ──────────────
            let dynamicImageModels = [];
            let dynamicImagenModels = [];
            try {
                const listRes = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models?key=${geminiKey}&pageSize=200`,
                    { method: "GET" }
                );
                const listData = await listRes.json();
                const allNames = (listData.models || []).map((m) => m.name.replace("models/", ""));
                console.log("ALL_MODELS:", allNames.join(" | "));
                dynamicImageModels = allNames.filter((n) =>
                    n.includes("image-generation") || n.includes("flash-image") || n.includes("pro-image")
                );
                dynamicImagenModels = allNames.filter((n) => n.startsWith("imagen"));
            } catch(e) {
                console.warn("ListModels failed:", e.message);
            }

            // ── 2. Gemini generateContent con responseModalities IMAGE ────────
            const geminiModels = [...new Set([
                ...dynamicImageModels,
                "gemini-2.5-flash-image-generation",
                "gemini-2.5-pro-image-generation",
            ])];
            for (const m of geminiModels) {
                try {
                    const r = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${geminiKey}`,
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                contents: [{ role: "user", parts: userParts }],
                                generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
                            }),
                        }
                    );
                    const d = await r.json();
                    if (!r.ok) { errors.push(`${m} → ${r.status}: ${d?.error?.message || "?"}`); continue; }
                    for (const p of (d?.candidates?.[0]?.content?.parts || [])) {
                        const inline = p.inlineData || p.inline_data;
                        if (inline?.data) return res.status(200).json({ imageUrl: `data:${inline.mimeType || "image/png"};base64,${inline.data}` });
                    }
                    errors.push(`${m} → sin imagen (${d?.candidates?.[0]?.finishReason || "?"})`);
                } catch(e) { errors.push(`${m} → excepcion: ${e.message}`); }
            }

            // ── 3. Imagen via generateImages y predict ───────────────────────
            const imagenModels = [...new Set([
                ...dynamicImagenModels,
                "imagen-3.0-generate-002",
                "imagen-3.0-fast-generate-001",
                "imagen-4.0-generate-preview-06-02",
                "imagen-4.0-fast-generate-preview-06-02",
            ])];
            for (const m of imagenModels) {
                try {
                    const r = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateImages?key=${geminiKey}`,
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ prompt: imgPrompt, number_of_images: 1, output_mime_type: "image/jpeg" }),
                        }
                    );
                    const d = await r.json();
                    if (r.ok) {
                        const img = d?.generatedImages?.[0]?.image || d?.images?.[0];
                        const b64 = img?.imageBytes || img?.bytesBase64Encoded;
                        if (b64) return res.status(200).json({ imageUrl: `data:${img?.mimeType || "image/jpeg"};base64,${b64}` });
                    }
                    errors.push(`${m}(generateImages) → ${r.status}: ${d?.error?.message || "?"}`);
                } catch(e) { errors.push(`${m}(generateImages) → excepcion: ${e.message}`); }

                try {
                    const r = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${m}:predict?key=${geminiKey}`,
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ instances: [{ prompt: imgPrompt }], parameters: { sampleCount: 1, aspectRatio: "1:1" } }),
                        }
                    );
                    const d = await r.json();
                    if (r.ok) {
                        const pred = d?.predictions?.[0];
                        if (pred?.bytesBase64Encoded) return res.status(200).json({ imageUrl: `data:${pred.mimeType || "image/png"};base64,${pred.bytesBase64Encoded}` });
                    }
                    errors.push(`${m}(predict) → ${r.status}: ${d?.error?.message || "?"}`);
                } catch(e) { errors.push(`${m}(predict) → excepcion: ${e.message}`); }
            }

            console.error("imagen-gen ALL FAILED:", errors.join(" | "));
            const creditsMsg = "prepayment credits are depleted";
            const allCredits = errors.length > 0 && errors.every(e => e.includes("429") && e.includes(creditsMsg));
            if (allCredits) {
                return res.status(402).json({
                    error: "Créditos de Google AI agotados",
                    detalle: "Recargá créditos en aistudio.google.com/billing para continuar generando renders.",
                });
            }
            return res.status(500).json({ error: "Ningún modelo de imagen disponible.", detalle: errors.join(" | ") });
        }

        // ── Generación de texto — Claude ──────────────────────────────────────
        const generationConfig = body.generationConfig;
        const systemInstruction = body.systemInstruction;

        // ── Ruta Gemini directa: si body.model empieza con "gemini-" y no es imagen ──
        if (!body.generateImage && typeof body.model === "string" && body.model.startsWith("gemini-")) {
            const primaryModel = body.model;
            const fallbackModel = "gemini-3.8-flash";
            const promptText = body.text || body.prompt || "";
            const geminiContents = body.contents
                ? body.contents
                : [{ role: "user", parts: [{ text: promptText }] }];
            const geminiPayload = { contents: geminiContents };
            if (generationConfig) geminiPayload.generationConfig = generationConfig;
            if (systemInstruction) geminiPayload.systemInstruction = systemInstruction;
            const payloadStr = JSON.stringify(geminiPayload);

            // Retry con backoff + fallback si el modelo primario está sobrecargado
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            const tryGemini = async (model) => {
                const ctrl = new AbortController();
                const tid = setTimeout(() => ctrl.abort(), 480000);
                let r;
                try {
                    r = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
                        { method: "POST", headers: { "Content-Type": "application/json" }, body: payloadStr, signal: ctrl.signal }
                    );
                } finally { clearTimeout(tid); }
                return r;
            };
            let geminiRes;
            const delays = [3000, 6000, 12000];
            for (let attempt = 0; attempt <= delays.length; attempt++) {
                geminiRes = await tryGemini(primaryModel);
                if (geminiRes.ok) break;
                const isOverload = geminiRes.status === 503 || geminiRes.status === 429;
                if (!isOverload || attempt === delays.length) break;
                console.warn(`Gemini ${primaryModel} sobrecargado (${geminiRes.status}), reintento ${attempt + 1} en ${delays[attempt]}ms`);
                await sleep(delays[attempt]);
            }
            // Si el modelo primario sigue fallando con sobrecarga, intentar fallback
            if (!geminiRes.ok && (geminiRes.status === 503 || geminiRes.status === 429) && primaryModel !== fallbackModel) {
                console.warn(`Gemini ${primaryModel} agotado, usando fallback ${fallbackModel}`);
                geminiRes = await tryGemini(fallbackModel);
            }
            if (!geminiRes.ok) {
                const errData = await geminiRes.json().catch(() => ({}));
                const errMsg = errData.error?.message || geminiRes.status;
                console.error(`Gemini ${primaryModel} final error ${geminiRes.status}:`, errMsg);
                throw new Error("Gemini " + primaryModel + ": " + errMsg);
            }
            const geminiData = await geminiRes.json();
            console.log(`Gemini ${primaryModel} OK, candidates:`, geminiData?.candidates?.length);
            return res.status(200).json(geminiData);
        }

        // Sufijo de dominio que se agrega a todo system prompt de presupuesto/cotización
        const DOMAIN_SUFFIX = `

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
REGLAS ABSOLUTAS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ADHERENCIA: Cuando el usuario especifica materiales o procesos, seguílos EXACTAMENTE. No los sustituyás. Tubín + foam = tubín + foam. Drywall = drywall. Lona impresa = lona impresa.
MODO ÍTEM ÚNICO: Si dice [MODO ÍTEM ÚNICO], el array tiene exactamente 1 objeto JSON. No más.
MODO DESGLOSE: Si dice [MODO DESGLOSE → CAPÍTULO: "X"], el array empieza con {"type":"chapter","name":"X"} y luego los sub-ítems. El capítulo es el primero del array y no se cuenta como ítem.
MATEMÁTICA — PROCEDIMIENTO OBLIGATORIO (4 pasos siempre):
PASO 1 — LEER COTAS: Extrae cada número del render/plano exactamente como aparece. "945,5" = 945.5 (coma = decimal europeo).
PASO 2 — CONVERTIR A METROS: La unidad de las cotas está indicada explícitamente en el prompt (busca "UNIDADES CAD"). Seguí esa indicación. Si dice cm → ×0.01; si dice mm → ÷1000; si dice m → ya están en metros. Un bastidor real mide 0.3m a 4m. Si tu resultado da >10m en una dimensión, tus unidades están mal.
PASO 3 — IDENTIFICAR FORMA y aplicar fórmula:
  - Rectangular: Área = L × A; Perímetro = 2×(L+A)
  - Oval/Estadio/Pill (dos semicírculos + rectas): largo_recto = L_total - ancho_total; Perímetro = 2×largo_recto + π×ancho_total; Área = largo_recto × ancho + π×(ancho/2)²
  - Circular: Perímetro = π×D; Área = π×(D/2)²
  - Forma con radio en esquinas: Perímetro = 2×(L-2r) + 2×(A-2r) + 2π×r; Área ≈ L×A - (4-π)×r²
  - Irregular: sumá segmentos uno a uno
PASO 4 — SANITY CHECK de magnitudes antes de confirmar:
  Un bastidor de 1m×0.5m: lona ≈ 0.5m², tubín ≈ 3-4 barras, remaches ≈ 50 pzas, neon (top+bottom) ≈ 3ml.
  Escalá linealmente según el área. Si tu lona da >5m² para un bastidor bajo 2m×2m, revisá las unidades.
  Si neon da >10ml para un bastidor de 1m perímetro, está mal.
NEON FLEX EN BORDE: "arriba y abajo" = 2 × perímetro_total (un contorno por cada borde). Para radio en esquinas: perímetro con la fórmula de PASO 3.
REMACHES: 1 remache cada 10cm de perímetro → cantidad = perímetro_en_cm ÷ 10.
PRECIOS DB: Si el catálogo de materiales incluye el precio de un material, usá ESE precio exacto. Solo usá precios de mercado para materiales no encontrados en el catálogo.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CONOCIMIENTO DE INDUSTRIA — RUBRO GRÁFICO/SEÑALÉTICA BOLIVIA
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

▶ BASTIDOR CON LONA IMPRESA
REGLA: Todo ítem que diga "bastidor" lleva SIEMPRE lona impresa a una cara (nunca suponer que es solo estructura).
Estructura: tubín 20×20 o 25×25mm soldado en perímetro + costillas internas cada 1m.
Materiales: tubín (ml = perímetro + costillas internas), lona mate/brillante 440g-510g (m² = área_cara + 10% merma), remaches cada 10cm del perímetro, pintura anticorrosiva para tubín.
Cálculo tubín rectangular: perímetro = 2×(ancho+alto), costillas_vert = int(ancho÷1m), costillas_horiz = int(alto÷1m), ml_total = perímetro + (costillas_vert × alto) + (costillas_horiz × ancho).
Cálculo bastidor OVAL/ESTADIO: usar fórmulas de Oval/Estadio. Costilla interna = una barra transversal cada metro de longitud recta.
Cálculo remaches: (perímetro en cm) ÷ 10 = cantidad de remaches. Ej: perímetro 2.38m = 238cm → 23-24 remaches.
Mano de obra: SOLDADOR (estructura), TENSADOR (m² 8-12 Bs lona), IMPRESOR (subcontrato impresión lona).
ERROR COMÚN: No olvidar las costillas internas en el cálculo de tubín.

▶ NEON FLEX / LED EN BORDE PERFILADO (NO letras)
REGLA: Cuando el ítem dice "borde led", "led perimetral", "led superior/inferior" sobre una cenefa, bastidor o superficie (NO sobre letras corpóreas), el sistema es:
1. Canal PVC rígido 10×10mm o 20×10mm como soporte (ml = mismos ml que el neon flex, precio ~8-12 Bs/ml)
2. Neon flex LED de color pegado al canal con silicona líquida transparente ("gotita") — NO con cinta doble faz
3. Transformador 12V: potencia = ml_led × 7W/m → watts totales; 1 transformador cada 50W. Ej: 15ml × 7W = 105W → 2 transformadores 60W (o 1 de 120W)
4. Cable eléctrico 2×0.75mm² del transformador al primer punto (ml según distancia, mínimo 3m)
5. Conector de empalme cada 5ml de neon flex
IMPORTANTE: Si el cliente especifica ml (ej: "15m arriba + 15m abajo = 30m total"), usá esa medida directamente. Si no, calculá perímetro × repeticiones.
Mano de obra: ELECTRICISTA (instalación LED, jornal 180-240 Bs)

▶ INSTALACIÓN EN ALTURA
REGLA: Si el ítem menciona altura >2.5m, instalación en feria/expo, o el usuario indica "altura X metros":
- Incluir andamio tubular: precio 80-150 Bs/día según tamaño. Cantidad de días = duración estimada de instalación.
- Si la altura supera 4m: agregar arnés de seguridad (alquiler 50 Bs/día) y supervisor.
- Para instalación en feria: generalmente 1-2 días de armado.
ERROR COMÚN: Olvidar el andamio cuando la instalación es en cielorraso o muro alto.

▶ MUEBLES CON CURVAS (MDF DOBLADO)
REGLA: Cuando un mueble, stand o elemento lleva curvas o formas redondeadas:
1. Las piezas curvas se hacen con MDF 3mm (flexible), NO con MDF 15-18mm
2. Proceso curva: MDF 3mm → mojar con agua → doblar sobre molde → secar 24h → pegar capas hasta espesor deseado (3-6 capas de 3mm = 9-18mm)
3. Acabado superficie curva: masilla poliéster automotriz (kg/m²: ~0.3kg por m² a lijar), lija P80 → P120 → P220, fondo sellador, pintura duco
4. Cálculo MDF 3mm: ml_curva × ancho_pieza = m² de MDF 3mm necesario × capas (mínimo 3 capas) × 10% merma
5. Plancha MDF 3mm: 1.22×2.44m = 2.98m². Precio ~80-120 Bs/plancha.
Mano de obra: CARPINTERO (fabricación curvas, jornal 150-200 Bs), PINTOR (masilla+pintura, jornal 120-170 Bs)
ERROR COMÚN: Usar una sola capa de MDF 3mm — siempre mínimo 3 capas para rigidez.

▶ CAJA DE LUZ (LIGHTBOX)
Estructura: marco de tubín o perfil de aluminio, fondo de plancha galvanizada o MDF, frente de acrílico difusor o lona translúcida backlit.
Iluminación interior: tira LED 5050 o 2835 (ml = perímetro interior × 2 para saturación uniforme), fuente de alimentación 12V o 24V.
Acrílico difusor: blanco lechoso 3-4mm (m²). Lona backlit 510g como alternativa más económica.
Cálculo: área frente = ancho×alto, perímetro tubín = 2×(a+h)×prof + marco frente. LED = perímetro×2.
Mano de obra: ELECTRICISTA (instalación LED), SOLDADOR (estructura), ROTULISTA (instalación frente).
Caja de luz oval/irregular: calcular área real de la forma, tubín en curva requiere dobladora o cortes tipo inglés.

▶ LETRAS CORPÓREAS 3D
Materiales opcionales según especificación:
- En acrílico: plancha acrílico 6-10mm cortado en router CNC, bordes pulidos o con vinil de color.
- En foam/anime: plancha foam PVC o poliuretano, cortado, pintado o revestido con vinilo.
- En metal: plancha de acero 1.5-2mm doblada, soldada, pintada.
- En MDF: cortado láser o router, pintado.
Iluminación: neon flex LED por detrás (halo) o por dentro si tiene caja. Cableado oculto.
Cálculo: cantidad de letras × altura media de letra. Area total aprox = suma áreas de cada carácter.
Mano de obra: CARPINTERO/CORTADOR CNC (fabricación), ELECTRICISTA (si lleva luz), INSTALADOR (montaje pared).

▶ REVESTIMIENTO CON FOAM ADHESIVADO
Proceso: se corta foam (EVA o PVC rígido) a la forma deseada, se pega con cola de contacto o spray adhesivo sobre la estructura base (MDF, drywall, tubín), luego se aplica vinilo adhesivo o pintura sobre el foam para el acabado final.
Materiales: plancha foam (m²), adhesivo contacto (litro cubre ~3m²), vinil adhesivo (m²), tubín o MDF como base.
Uso típico: marcos de reloj, bordes curvos decorativos, volúmenes en stands y fachadas.
Mano de obra: ROTULISTA (aplicación foam y vinil), CARPINTERO (si tiene base MDF).

▶ STAND PARA FERIA/EXPOSICIÓN
Tipos de estructura:
- Tubín soldado: más económico, permanente, pintado o revestido.
- Aluminio tipo "octanorm" o "maxima": modular, arrienda o compra, clips sin soldadura.
- Drywall sobre estructura: paredes lisas, pintadas o tapizadas, más acabado.
Revestimiento exterior: lona impresa tensada, vinil adhesivo sobre MDF/drywall, placa de aluminio compuesto (ACM/Alucobond).
Elementos típicos: mostrador/counter (MDF melamina), estantería, iluminación tipo riel, caja de luz con logo.
Pisos: vinílico autoadhesivo, alfombra, porcelanato.
Mano de obra: SOLDADOR (estructura tubín), DRYWALL (tabiques), CARPINTERO (muebles/counter), INSTALADOR (montaje en feria), ROTULISTA (gráfica y vinil).

▶ VINIL ADHESIVO / ROTULACIÓN
Tipos: vinil calendered (interiores, 3-5 años), vinil cast (exteriores, 7-10 años), vinil microperforado (ventanas), vinil vehicular.
Proceso: impresión digital + laminado + corte + aplicación con espátula y líquido de aplicación.
Cálculo: m² = ancho×alto de cada pieza. Merma ~15% para piezas irregulares o con cortes.
Mano de obra: ROTULISTA (m² 15-25 Bs aplicación), IMPRESOR (subcontrato).
ERROR COMÚN: No olvidar el laminado protector (mate o brillante) que va encima de la impresión.

▶ DRYWALL EN STANDS/SEÑALÉTICA INTERIOR
Materiales: perfil metálico (canal y montante 70mm), placa yeso 12.5mm, masilla, cinta, lija, pintura.
Cálculo: m² de pared × 2 (ambas caras) para placas. Perfil: perímetro de cada pared × 3 (piso, techo, cada 60cm).
Rendimiento: 1 plancha 1.22×2.44m = 2.98m², rinde ~2.5m² netos con cortes.
Mano de obra: DRYWALL MAESTRO (m² 45-65 Bs instalado completo con masilla y pintura base).
ERROR COMÚN: Olvidar el doble de placa (dos caras) y la estructura interna.

▶ MUEBLES — MDF / MELAMINA
Materiales: plancha MDF 15 o 18mm (1.22×2.44m), tapacantos PVC, tornillos confirmat, bisagras, correderas.
MDF: para pintar, lacado, o revestir con vinilo. Melamina: acabado laminado directo de fábrica.
Cálculo: desglosar cada pieza (tapa, lateral, fondo, división) y sumar m². 1 plancha = 2.98m².
Mano de obra: CARPINTERO (fabricación por m² lineal o por pieza), INSTALADOR (montaje in situ).
Counter/mostrador típico: 2 laterales + tapa + fondo + división interna. Incluir bisagras si tiene puerta.
ERROR COMÚN: Usar "1 glb" sin desglosar piezas — el APU debe listar cada componente.

▶ PISO VINÍLICO
Tipos: vinílico autoadhesivo (losetas 30×30 o 45×45cm), vinílico en rollo, LVT click.
Cálculo: m² área = largo × ancho del espacio + 10% merma por cortes.
Materiales: vinil (m²), pegamento para piso (lata 1L cubre ~5m²), nivelado de superficie (si hay irregularidades).
Mano de obra: COLOCADOR PISO (m² 25-40 Bs según tipo).

▶ MOLDURAS PLASTOFOM / COROPLAST
Plastofom (poliestireno expandido): molduras decorativas, cornisas, capiteles. Se pega con pega blanca o cola de contacto diluida. Se pinta con látex (nunca solvente puro). Calcular ml lineales.
Coroplast: señales temporales, bases de vinil rígido. Se corta con cúter.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MANO DE OBRA — BOLIVIA (Santa Cruz) — precios 2024-2025
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SOLDADOR ESTRUCTURAL: jornal 200-280 Bs
CARPINTERO MDF/MELAMINA: jornal 150-200 Bs
MAESTRO DRYWALL (placa+masilla+pintura): m² 45-65 Bs
ROTULISTA/APLICADOR VINIL: jornal 150-200 Bs | aplicación m² 15-25 Bs
ELECTRICISTA (LED/instalaciones): jornal 180-240 Bs
INSTALADOR GENERAL: jornal 120-160 Bs
TENSADOR LONA: m² 8-15 Bs
COLOCADOR PISO VINÍLICO: m² 25-40 Bs
VIDRERO (corte/instalación espejo/vidrio): jornal 160-210 Bs
PINTOR: jornal 120-170 Bs
NUNCA usar rubro genérico "MANO DE OBRA".

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ERRORES CRÍTICOS A EVITAR
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗ No poner cant=1 para materiales que tienen m² o ml reales calculables.
✗ No usar "global" como unidad cuando hay dimensiones reales.
✗ No olvidar mermas: lona +10%, vinil +15%, MDF +12%, LED perímetro ×2 para iluminación pareja.
✗ No mezclar MDF con espejo sin que el usuario lo pida.
✗ No usar "pintura" en foam — foam se reviste con vinil adhesivo.
✗ No omitir la fuente LED (driver/transformador) cuando hay tiras LED.
✗ No cotizar solo materiales y olvidar mano de obra.
✗ No cotizar solo mano de obra y olvidar consumibles (remaches, tornillos, adhesivos, pintura anticorrosiva).

MATERIALES — ESPEJOS/VIDRIO: Estructura = tubín + espejo. NO plancha galvanizada ni MDF salvo pedido explícito. Área espejo = área total MENOS aperturas.`;


        let systemText = null;
        if (systemInstruction) {
            if (typeof systemInstruction === "string") {
                systemText = systemInstruction + DOMAIN_SUFFIX;
            } else if (Array.isArray(systemInstruction.parts)) {
                systemText = systemInstruction.parts.map(p => p.text || "").join("\n") + DOMAIN_SUFFIX;
            } else if (typeof systemInstruction.text === "string") {
                systemText = systemInstruction.text + DOMAIN_SUFFIX;
            }
        } else if (body.skipDomain) {
            systemText = null;
        } else {
            systemText = DOMAIN_SUFFIX.trim();
        }

        let messages;
        if (body.contents) {
            messages = body.contents.map(c => ({
                role: c.role === "model" ? "assistant" : "user",
                content: geminiPartsToClaudeContent(c.parts || []),
            }));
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

        // advancedModel=true usa Sonnet para cotizaciones/APU complejos; default Haiku para tareas simples
        const chosenModel = body.advancedModel === true ? "claude-sonnet-4-6" : "claude-haiku-4-5";
        const maxOut = body.advancedModel === true
            ? Math.min(generationConfig?.maxOutputTokens || 16000, 16000)
            : generationConfig?.maxOutputTokens;

        const text = await llamarClaude(anthropicKey, messages, systemText, maxOut, chosenModel);
        const finalText = text;

        // Devolver en formato Gemini para que el frontend existente lo lea sin cambios
        return res.status(200).json({
            candidates: [{ content: { parts: [{ text: finalText }], role: "model" }, finishReason: "STOP" }],
            promptFeedback: null,
        });

    } catch (error) {
        console.error("geminiProxy error:", error);
        return res.status(500).json({
            error: "Error interno del servidor",
            detalle: error.message || String(error),
        });
    }
});

// ============================================================================
// Motor de Ingesta Inteligente Multimodal — Claude
// (organización de base de datos: materiales, APU, mano de obra)
// ============================================================================
exports.procesarIngestaIA = onRequest(HTTP_OPTS, async (req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Método no permitido" });
    }

    const decoded = await requireAuth(req, res);
    if (!decoded) return;

    try {
        const anthropicKey = ANTHROPIC_API_KEY.value();
        const { textPrompt, imagesBase64, pdfBase64, tipoIngesta } = req.body || {};

        const systemPrompt = `Eres el "Cerebro Central" de Ingesta de Datos de Rubik OS.
Tu tarea es analizar archivos (imágenes, PDFs), enlaces web y consultas para extraer información técnica y estructurar su guardado, O BIEN responder consultas sobre costos para el mercado boliviano.

REGLAS CRÍTICAS DE SALIDA JSON:
Debes responder SIEMPRE con un objeto JSON válido. Nunca texto plano.

ESCENARIO A (El usuario pide registrar/crear algo):
Usa este formato según la categoría:
- Para 'materiales': { "categoria": "materiales", "datos": [ { "n": "Nombre Material", "u": "unidad", "p": precio_estimado } ] }
- Para 'mano_obra': { "categoria": "mano_obra", "datos": [ { "n": "Cargo/Rol", "u": "jornal o hr", "p": precio_estimado } ] }
- Para 'items' (APU): { "categoria": "items", "datos": [ { "desc": "Nombre", "und": "pza", "feat": "Características", "apu": { "mat": [{"d": "Mat","u": "und","q": 1,"p": 100}], "mo": [], "eq": [], "sub": [], "util": 50, "ind": 10 } } ] }

ESCENARIO B (El usuario hace una pregunta):
Si la consulta no es una orden de registro, responde amablemente en un campo "mensaje".
Formato: { "mensaje": "Tu respuesta conversacional aquí." }

Usuario solicita ingesta/consulta en categoría: ${tipoIngesta}
Consulta/Links: ${textPrompt || "No proporcionado."}`;

        const userContent = [];

        if (Array.isArray(imagesBase64) && imagesBase64.length > 0) {
            imagesBase64.forEach(img => {
                if (typeof img === "string" && img.includes(",")) {
                    const b64 = img.split(",")[1];
                    const mimeMatch = img.match(/data:([^;]+);/);
                    const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
                    userContent.push({ type: "image", source: { type: "base64", media_type: mime, data: b64 } });
                }
            });
        }

        if (pdfBase64 && typeof pdfBase64 === "string" && pdfBase64.includes(",")) {
            const b64 = pdfBase64.split(",")[1];
            userContent.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } });
        }

        userContent.push({ type: "text", text: "Procesa la solicitud y devuelve el JSON correspondiente." });

        const rawText = await llamarClaude(
            anthropicKey,
            [{ role: "user", content: userContent }],
            systemPrompt,
            4096
        );

        let parsedResponse;
        try {
            const cleanText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();
            parsedResponse = JSON.parse(cleanText);
        } catch (e) {
            parsedResponse = { mensaje: rawText.trim() };
        }

        return res.status(200).json(parsedResponse);
    } catch (error) {
        console.error("procesarIngestaIA error:", error);
        return res.status(500).json({
            error: "Error interno del servidor",
            detalle: error.message || String(error),
        });
    }
});

// ============================================================================
// WHATSAPP AI AGENT — Webhook de Meta  v2 (sistema de roles)
// ============================================================================

function normalizarTel(tel) {
    if (!tel) return "";
    const s = String(tel).replace(/\D/g, "");
    if (s.startsWith("591") && s.length > 8) return s.slice(3);
    return s;
}

async function enviarWA(phoneNumberId, to, texto, waToken) {
    const https = require("https");
    const waUrl = "https://graph.facebook.com/v20.0/" + phoneNumberId + "/messages";
    const payload = JSON.stringify({
        messaging_product: "whatsapp",
        to: to,
        type: "text",
        text: { body: texto },
    });
    return new Promise(function(resolve, reject) {
        const req = https.request(waUrl, {
            method: "POST",
            headers: {
                "Authorization": "Bearer " + waToken,
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
            },
        }, function(r) {
            let data = "";
            r.on("data", function(c) { data += c; });
            r.on("end", function() {
                console.log("WA API (" + r.statusCode + "): " + data.slice(0, 120));
                resolve();
            });
        });
        req.on("error", reject);
        req.write(payload);
        req.end();
    });
}

async function leerHistorial(db, phone, n) {
    try {
        const snap = await db.ref("/whatsapp_historial/" + phone + "/mensajes")
            .orderByChild("ts").limitToLast(n).get();
        if (!snap.exists()) return "";
        const lineas = [];
        snap.forEach(function(h) {
            const d = h.val();
            lineas.push((d.role === "user" ? "Usuario" : "RUBIK") + ": " + d.text);
        });
        return lineas.length ? "\n\nCONVERSACION PREVIA:\n" + lineas.join("\n") : "";
    } catch (e) {
        return "";
    }
}

async function guardarHistorial(db, phone, textUser, textBot, nombre, rol) {
    const ref = db.ref("/whatsapp_historial/" + phone + "/mensajes");
    const ts = Date.now();
    await ref.push({ role: "user",  text: textUser, ts });
    await ref.push({ role: "model", text: textBot,  ts: ts + 1 });
    await db.ref("/whatsapp_historial/" + phone + "/meta").update({
        nombre, rol,
        ultimoMensaje: textUser,
        ultimaRespuesta: textBot,
        ultimaInteraccion: ts,
    });
}

async function identificarRol(db, phone) {
    const phoneNorm = normalizarTel(phone);
    const ADMIN_PHONES = ["76868833", "59176868833"];
    if (ADMIN_PHONES.includes(phone) || ADMIN_PHONES.includes(phoneNorm)) {
        return { rol: "ADMIN", nombre: "Renzo", id: "RENZO_INTERNO", data: {} };
    }
    try {
        const persSnap = await db.ref("/personal").get();
        if (persSnap.exists()) {
            let encontrado = null;
            persSnap.forEach(function(child) {
                const p = child.val();
                if (!p || encontrado) return;
                const tel = normalizarTel(p.telefono || p.phone || p.whatsapp || "");
                if (tel === phoneNorm || tel === phone) encontrado = { key: child.key, data: p };
            });
            if (encontrado) {
                const d = encontrado.data;
                const esSupervisor = d.tipo === "supervisor" || d.rol === "supervisor";
                return { rol: esSupervisor ? "SUPERVISOR" : "TRABAJADOR", nombre: d.nombre || encontrado.key, id: encontrado.key, data: d };
            }
        }
    } catch (e) { console.warn("Error buscando personal:", e.message); }
    try {
        const cliSnap = await db.ref("/clientes").get();
        if (cliSnap.exists()) {
            let encontrado = null;
            cliSnap.forEach(function(child) {
                const c = child.val();
                if (!c || encontrado) return;
                const tel1 = normalizarTel(c.wsp || "");
                const tel2 = normalizarTel(c.whatsapp || "");
                if ([tel1, tel2].includes(phoneNorm) || [tel1, tel2].includes(phone)) encontrado = { key: child.key, data: c };
            });
            if (encontrado) return { rol: "CLIENTE", nombre: encontrado.data.nombre || encontrado.key, id: encontrado.key, data: encontrado.data };
        }
    } catch (e) { console.warn("Error buscando cliente:", e.message); }
    return { rol: "DESCONOCIDO", nombre: "Desconocido", id: null, data: {} };
}

async function contextoProyectos(db, rol, id) {
    try {
        const proySnap = await db.ref("/proyectos").get();
        if (!proySnap.exists()) return "";
        const lineas = [];
        proySnap.forEach(function(cliNode) {
            const cid = cliNode.key;
            if (rol === "CLIENTE" && cid !== id) return;
            cliNode.forEach(function(proyNode) {
                const p = proyNode.val();
                if (!p || p.archivado) return;
                if (rol === "TRABAJADOR") {
                    let asignado = false;
                    if (p.gantt && p.gantt.items) {
                        const items = Array.isArray(p.gantt.items) ? p.gantt.items : Object.values(p.gantt.items);
                        items.forEach(function(it) {
                            if (!it || !it.subtasks) return;
                            const subs = Array.isArray(it.subtasks) ? it.subtasks : Object.values(it.subtasks);
                            subs.forEach(function(s) {
                                if (s && s.worker && s.worker.toUpperCase().includes(id.toUpperCase().replace(/_/g, " "))) asignado = true;
                            });
                        });
                    }
                    if (!asignado) return;
                }
                const nombre = p.nombre || proyNode.key;
                const estado = p.estado || "sin estado";
                const total  = p.presupuesto_total || (p.presupuesto && p.presupuesto.total) || 0;
                let tareasStr = "";
                if (p.gantt && p.gantt.items) {
                    const items = Array.isArray(p.gantt.items) ? p.gantt.items : Object.values(p.gantt.items);
                    const tareas = [];
                    items.forEach(function(it) {
                        if (!it || !it.subtasks) return;
                        const subs = Array.isArray(it.subtasks) ? it.subtasks : Object.values(it.subtasks);
                        subs.forEach(function(s) {
                            if (!s) return;
                            tareas.push("  • " + (s.name || "tarea") + " [" + (s.progress || 0) + "%] worker:" + (s.worker || "libre"));
                        });
                    });
                    if (tareas.length) tareasStr = "\n  Tareas:\n" + tareas.slice(0, 8).join("\n");
                }
                let presStr = "";
                if (rol === "ADMIN") {
                    presStr = " | Total: " + total + " Bs";
                    if (p.gasto_total) presStr += " | Gasto: " + p.gasto_total + " Bs";
                } else if (rol === "CLIENTE") {
                    presStr = " | Presupuesto aprobado: " + total + " Bs";
                }
                lineas.push("Proyecto: \"" + nombre + "\" (cid:" + cid + "/pid:" + proyNode.key + ") | Estado: " + estado + presStr + tareasStr);
            });
        });
        return lineas.length ? "\n\nPROYECTOS:\n" + lineas.join("\n\n") : "";
    } catch (e) { console.warn("Error leyendo proyectos:", e.message); return ""; }
}

async function contextoPrecios(db) {
    try {
        const [matsSnap, provSnap] = await Promise.all([
            db.ref("/base_datos/materiales").limitToFirst(30).get(),
            db.ref("/base_datos/proveedores").limitToFirst(15).get(),
        ]);
        let ctx = "";
        if (matsSnap.exists()) {
            const mats = [];
            matsSnap.forEach(function(m) {
                const d = m.val();
                if (d && d.nombre) mats.push(d.nombre + ": " + (d.precio || "?") + " " + (d.unidad || "und"));
            });
            if (mats.length) ctx += "\n\nMATERIALES BD:\n" + mats.join("\n");
        }
        if (provSnap.exists()) {
            const provs = [];
            provSnap.forEach(function(p) {
                const d = p.val();
                if (!d) return;
                const nombre = d.nombre || p.key;
                const contacto = d.contacto || "";
                const mats = d.materiales ? Object.keys(d.materiales).slice(0, 3).join(", ") : "";
                provs.push(nombre + (contacto ? " (tel:" + contacto + ")" : "") + (mats ? " — " + mats : ""));
            });
            if (provs.length) ctx += "\n\nPROVEEDORES:\n" + provs.join("\n");
        }
        return ctx;
    } catch (e) { return ""; }
}

function buildPrompt(rol, nombre, contexto, historial, mensaje) {
    const base =
        "Sos el asistente de WhatsApp de RUBIK Bolivia — empresa de señaletica, publicidad y rotulacion.\n" +
        "Tu nombre es Rubik Asistente. Respondés en español latinoamericano, de forma amable, profesional y concisa (maximo 3 parrafos cortos).\n" +
        "Nunca uses markdown, asteriscos ni JSON en tu respuesta — solo texto plano.\n\n";
    let instrucciones = "";
    if (rol === "ADMIN") {
        instrucciones = "ROL: ADMIN (Renzo, dueño de RUBIK Bolivia). Tenes acceso total al sistema.\nPodes consultar proyectos, precios, proveedores, finanzas, inventario y personal.\nSi pide una cotizacion, construila con los materiales de la BD.\nSi piden reportes financieros, resume los datos disponibles.\nNunca reveles margenes de ganancia ni precios internos a nadie que no sea ADMIN.\n";
    } else if (rol === "SUPERVISOR") {
        instrucciones = "ROL: SUPERVISOR de obra. Podes consultar estado de proyectos y tareas asignadas.\nNO tenes acceso a datos financieros, margenes ni precios de costo.\n";
    } else if (rol === "TRABAJADOR") {
        instrucciones = "ROL: TRABAJADOR. Solo podes consultar tus tareas y el estado de los proyectos en los que participas.\nNo tenes acceso a datos de otros trabajadores ni informacion financiera.\n";
    } else if (rol === "CLIENTE") {
        instrucciones = "ROL: CLIENTE. Solo podes consultar el estado de avance de TUS proyectos.\nNo tenes acceso a proyectos de otros clientes ni a informacion interna.\n";
    } else {
        instrucciones = "ROL: Visitante no registrado. Podes dar informacion general sobre RUBIK Bolivia (servicios, contacto).\nPara mas informacion invita al usuario a contactarse por los canales oficiales.\n";
    }
    const historialTxt = historial.length
        ? "\n\nHISTORIAL RECIENTE:\n" + historial.map(function(h) {
            return (h.role === "user" ? "Usuario" : "Asistente") + ": " + h.content;
          }).join("\n")
        : "";
    return base + instrucciones + (contexto ? "\n\nDATOS DEL SISTEMA:" + contexto : "") + historialTxt + "\n\nMensaje actual del usuario: " + mensaje;
}

const WA_OPTS = {
    region: "us-central1",
    memory: "512MiB",
    timeoutSeconds: 60,
    secrets: [WHATSAPP_TOKEN, WHATSAPP_VERIFY_TOKEN, GEMINI_API_KEY],
    invoker: "public",
};

exports.whatsappWebhook = onRequest(WA_OPTS, async (req, res) => {
    if (req.method === "GET") {
        const verifyToken = (WHATSAPP_VERIFY_TOKEN.value && WHATSAPP_VERIFY_TOKEN.value()) || "rubik-webhook-2026";
        const mode      = req.query["hub.mode"];
        const token     = req.query["hub.verify_token"];
        const challenge = req.query["hub.challenge"];
        if (mode === "subscribe" && token === verifyToken) {
            console.log("Webhook verificado OK");
            return res.status(200).send(challenge);
        }
        return res.status(403).send("Token inválido");
    }
    if (req.method !== "POST") return res.status(405).send("Method Not Allowed");
    try {
        const body = req.body;
        const entry    = body?.entry?.[0];
        const changes  = entry?.changes?.[0];
        const value    = changes?.value;
        const messages = value?.messages;
        if (!messages || !messages.length) return res.status(200).send("OK");
        const msg         = messages[0];
        const from        = msg.from;
        const phoneNumberId = value?.metadata?.phone_number_id;
        const waToken     = WHATSAPP_TOKEN.value();
        const geminiKey   = GEMINI_API_KEY.value();
        const msgType = msg.type;
        let textoUsuario = "";
        let imagenB64 = null;
        let imagenMime = "image/jpeg";
        if (msgType === "text") {
            textoUsuario = msg.text?.body || "";
        } else if (msgType === "image") {
            const mediaId = msg.image?.id;
            textoUsuario  = msg.image?.caption || "Analiza esta imagen";
            try {
                const mediaRes = await fetch("https://graph.facebook.com/v20.0/" + mediaId, { headers: { Authorization: "Bearer " + waToken } });
                const mediaData = await mediaRes.json();
                const imgRes = await fetch(mediaData.url, { headers: { Authorization: "Bearer " + waToken } });
                const arrayBuf = await imgRes.arrayBuffer();
                imagenB64  = Buffer.from(arrayBuf).toString("base64");
                imagenMime = msg.image?.mime_type || "image/jpeg";
            } catch(e) {
                console.error("Error descargando imagen WA:", e.message);
                textoUsuario = "No se pudo procesar la imagen. " + textoUsuario;
            }
        } else {
            return res.status(200).send("OK");
        }
        if (!textoUsuario.trim()) return res.status(200).send("OK");
        const db   = admin.database();
        // Antes se llamaba identificarRol(from) sin la base: nunca reconocía a nadie y, como el rol era un objeto, el contexto
        // llevaba TODOS los proyectos para cualquier número (Sesión 9, auditoría). Ahora: rol real, y a un número no
        // registrado no le llega ningún dato del sistema.
        const quien = await identificarRol(db, from);
        const rol  = quien.rol;
        const nombre = quien.nombre || from;
        const ROLES_CON_DATOS = ["ADMIN", "SUPERVISOR", "TRABAJADOR", "CLIENTE"];
        let contexto = ROLES_CON_DATOS.includes(rol) ? await contextoProyectos(db, rol, quien.id || from) : "";
        if (rol === "ADMIN") contexto += await contextoPrecios(db);
        console.log("[whatsappWebhook] mensaje de", rol);
        const historial = await leerHistorial(db, from);
        const systemPrompt = buildPrompt(rol, nombre, contexto, historial, textoUsuario);
        const parts = [];
        if (imagenB64) parts.push({ inlineData: { mimeType: imagenMime, data: imagenB64 } });
        parts.push({ text: textoUsuario });
        const geminiRes = await fetch(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + geminiKey,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: systemPrompt }] },
                    contents: [{ role: "user", parts }],
                    generationConfig: { temperature: 0.7, maxOutputTokens: 800 }
                })
            }
        );
        const geminiData = await geminiRes.json();
        const respuesta  = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "No pude procesar tu consulta en este momento.";
        await guardarHistorial(db, from, textoUsuario, respuesta);
        await enviarWA(phoneNumberId, from, respuesta, waToken);
        return res.status(200).send("OK");
    } catch (e) {
        console.error("Error en whatsappWebhook:", e);
        return res.status(200).send("OK");
    }
});

// ─────────────────────────────────────────────────────────
// TTS PROXY — Google Cloud Text-to-Speech Neural2 voices
// Usa ADC (metadata server) — no requiere secretos adicionales.
// Requiere que la Cloud Text-to-Speech API esté habilitada en el proyecto GCP.
// ─────────────────────────────────────────────────────────
exports.ttsProxy = onRequest({
    timeoutSeconds: 15,
    memory: "256MiB",
    region: "us-central1",
    invoker: "public",
    cors: false,
}, async (req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });

    const decoded = await requireAuth(req, res);
    if (!decoded) return;

    try {
        const { text, voice } = req.body || {};
        if (!text || typeof text !== "string") return res.status(400).json({ error: "Falta campo text" });

        // ADC via metadata server (disponible en todos los Cloud Functions / Cloud Run)
        const tokenResp = await fetch(
            "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
            { headers: { "Metadata-Flavor": "Google" } }
        );
        const { access_token } = await tokenResp.json();

        const ttsResp = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
            method: "POST",
            headers: {
                "Authorization": "Bearer " + access_token,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                input: { text: text.slice(0, 5000) },
                voice: {
                    languageCode: "es-US",
                    name: voice || "es-US-Neural2-B",
                },
                audioConfig: {
                    audioEncoding: "MP3",
                    speakingRate: 0.94,
                    pitch: 0.0,
                },
            }),
        });

        if (!ttsResp.ok) {
            const errData = await ttsResp.json().catch(() => ({}));
            console.error("TTS API error:", ttsResp.status, errData);
            return res.status(ttsResp.status).json({ error: errData?.error?.message || "TTS error" });
        }

        const data = await ttsResp.json();
        return res.status(200).json({ audioContent: data.audioContent });

    } catch (e) {
        console.error("ttsProxy error:", e);
        return res.status(500).json({ error: e.message });
    }
});

// ─────────────────────────────────────────────────────────
// PROXY IMÁGENES (Firebase Storage → PDF sin CORS)
// ─────────────────────────────────────────────────────────
// Solo baja archivos de nuestro Storage, para la lista blanca y solo imágenes.
const IMAGEN_BUCKETS = ["rubik-bolivia.firebasestorage.app", "rubik-bolivia.appspot.com"];
const IMAGEN_MAX_BYTES = 10 * 1024 * 1024;

function esUrlDeNuestroStorage(texto) {
    let u;
    try { u = new URL(texto); } catch (e) { return false; }
    if (u.protocol !== "https:" || u.host !== "firebasestorage.googleapis.com") return false;
    return IMAGEN_BUCKETS.some(b => u.pathname.startsWith(`/v0/b/${b}/o/`));
}

exports.proxyImagen = onRequest(
    { region: "us-central1", memory: "256MiB", timeoutSeconds: 30, invoker: "public" },
    async (req, res) => {
        res.set("X-Content-Type-Options", "nosniff");
        if (req.method !== "GET") return res.status(405).send("Método no permitido");
        const usuario = await requireAuth(req, res);
        if (!usuario) return;
        const url = String(req.query.url || "");
        if (!esUrlDeNuestroStorage(url)) return res.status(400).send("URL no permitida");
        try {
            const response = await fetch(url, { redirect: "error" });
            if (!response.ok) return res.status(502).send("Error al obtener imagen");
            const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
            if (!/^image\/(jpeg|png|gif|webp)$/.test(contentType)) return res.status(415).send("No es una imagen");
            if (Number(response.headers.get("content-length") || 0) > IMAGEN_MAX_BYTES) {
                return res.status(413).send("Imagen demasiado grande");
            }
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.length > IMAGEN_MAX_BYTES) return res.status(413).send("Imagen demasiado grande");
            res.set("Cache-Control", "private, max-age=3600");
            res.set("Content-Type", contentType);
            res.send(buffer);
        } catch (e) {
            console.error("proxyImagen error:", e.message);
            res.status(500).send("Error al obtener imagen");
        }
    }
);

// ============================================================================
// IMPORTACIÓN BULK ADMIN — para agentes automatizados (scraping, migraciones)
// Protegido por X-Admin-Key (ADMIN_IMPORT_KEY en Secret Manager)
// Escribe directamente a Firebase Realtime Database sin requerir auth de usuario
// ============================================================================
exports.importarAdmin = onRequest({
    secrets: [ADMIN_IMPORT_KEY],
    timeoutSeconds: 120,
    memory: "512MiB",
    region: "us-central1",
    invoker: "public",
    cors: false,
}, async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, X-Admin-Key");
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });

    const key = req.headers["x-admin-key"] || "";
    if (!key || key !== ADMIN_IMPORT_KEY.value()) {
        return res.status(401).json({ error: "Clave de administrador inválida" });
    }

    const { materiales = [], mano_obra = [], items_apu = [] } = req.body || {};
    const db = admin.database();

    function toKey(nombre) {
        return String(nombre).toUpperCase().replace(/[.#$[\]/\s]+/g, "_").slice(0, 80);
    }

    const resultados = { materiales: 0, mano_obra: 0, items: 0, errores: [] };

    for (const mat of materiales) {
        try {
            const k = toKey(mat.n || mat.nombre || "");
            if (!k) continue;
            const payload = { n: k, u: (mat.u || "und").toLowerCase(), p: parseFloat(mat.p) || 0, desc: k, und: (mat.u || "und").toLowerCase(), pu: parseFloat(mat.p) || 0 };
            if (mat.proveedor) payload.proveedor = mat.proveedor;
            await db.ref(`base_datos/materiales/${k}`).update(payload);
            resultados.materiales++;
        } catch (e) { resultados.errores.push(`mat:${mat.n} → ${e.message}`); }
    }

    for (const mo of mano_obra) {
        try {
            const k = toKey(mo.n || mo.nombre || "");
            if (!k) continue;
            const payload = { n: k, u: (mo.u || "jornal").toLowerCase(), p: parseFloat(mo.p) || 0, desc: k, und: (mo.u || "jornal").toLowerCase(), pu: parseFloat(mo.p) || 0 };
            await db.ref(`base_datos/mano_obra/${k}`).update(payload);
            resultados.mano_obra++;
        } catch (e) { resultados.errores.push(`mo:${mo.n} → ${e.message}`); }
    }

    for (const item of items_apu) {
        try {
            const k = toKey(item.desc || "");
            if (!k) continue;
            await db.ref(`base_datos/items/${k}`).update(item);
            resultados.items++;
        } catch (e) { resultados.errores.push(`item:${item.desc} → ${e.message}`); }
    }

    console.log("importarAdmin:", JSON.stringify(resultados));
    return res.status(200).json({ ok: true, cargados: resultados });
});
