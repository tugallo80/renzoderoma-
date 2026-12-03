/**
 * Historial del bot de WhatsApp de Rubik (Realtime Database: /whatsapp_historial/{número}).
 * Realtime Database rechaza el update ENTERO si algún valor es undefined ("values argument contains undefined"): pasó el
 * 01/12 con meta.nombre (contacto sin profile.name / sin nombre) y el bot dejó de guardar y de responder. Por eso todo lo
 * que se escribe pasa por sinUndefined y los textos y la meta tienen valores por defecto.
 */

/** Copia sin claves undefined (recursivo en objetos planos; los arrays quedan sin elementos undefined). */
function sinUndefined(v) {
  if (Array.isArray(v)) return v.filter((x) => x !== undefined).map(sinUndefined);
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const o = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = sinUndefined(x);
    return o;
  }
  return v;
}

const texto = (t) => (t === undefined || t === null ? "" : String(t));

/** La meta del contacto: nunca undefined (nombre y rol pueden faltar → null). */
function metaHistorial({nombre, rol, textUser, textBot, ts}) {
  return sinUndefined({
    nombre: nombre === undefined || nombre === "" ? null : String(nombre),
    rol: rol === undefined || rol === "" ? null : String(rol),
    ultimoMensaje: texto(textUser),
    ultimaRespuesta: texto(textBot),
    ultimaInteraccion: ts,
  });
}

async function guardarHistorial(db, phone, textUser, textBot, nombre, rol) {
  const ref = db.ref("/whatsapp_historial/" + phone + "/mensajes");
  const ts = Date.now();
  await ref.push({role: "user", text: texto(textUser), ts});
  await ref.push({role: "model", text: texto(textBot), ts: ts + 1});
  await db.ref("/whatsapp_historial/" + phone + "/meta").update(metaHistorial({nombre, rol, textUser, textBot, ts}));
}

/** Cuántos mensajes previos van al prompt si no se pide otra cantidad. */
const N_HISTORIAL = 10;

/**
 * Los últimos n mensajes del número, como LISTA [{role: "user" | "model", content}] (lo que espera buildPrompt). Antes
 * devolvía texto y se llamaba sin n: limitToLast(undefined) fallaba y el bot nunca usaba la conversación previa.
 * Nunca tira: ante cualquier error devuelve [] (el historial no puede frenar la respuesta).
 */
async function leerHistorial(db, phone, n) {
  const lim = Number.isInteger(n) && n > 0 ? Math.min(n, 50) : N_HISTORIAL;
  try {
    const snap = await db.ref("/whatsapp_historial/" + phone + "/mensajes").orderByChild("ts").limitToLast(lim).get();
    if (!snap || !snap.exists()) return [];
    const lista = [];
    snap.forEach((h) => {
      const d = h.val() || {};
      lista.push({role: d.role === "user" ? "user" : "model", content: texto(d.text)});
    });
    return lista;
  } catch (e) {
    console.warn("[whatsapp] no se pudo leer el historial:", e.message);
    return [];
  }
}

module.exports = {sinUndefined, metaHistorial, guardarHistorial, leerHistorial, N_HISTORIAL};
