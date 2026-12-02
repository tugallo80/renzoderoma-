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

module.exports = {sinUndefined, metaHistorial, guardarHistorial};
