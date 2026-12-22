/**
 * Subcliente: la marca dentro de un cliente (ej. PEPSI o CBN dentro de STRATIVA). Es un texto en el proyecto
 * (proyectos/{cid}/{pid}/subcliente) y en la app arma una subcarpeta por subcliente (proyectos-cliente.html).
 * Se guarda en mayúsculas; si ya hay un proyecto del cliente con el mismo subcliente (sin acentos ni mayúsculas),
 * se reusa esa forma para que no haya dos carpetas iguales.
 */
const clave = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toUpperCase();

function subclienteDe(p) { return p && typeof p.subcliente === "string" ? p.subcliente.trim() : ""; }

/** Limpia el texto y reusa la forma ya guardada en otro proyecto del mismo cliente (ps = proyectos/{cid}). */
function limpiarSubcliente(texto, ps) {
    const t = String(texto || "").replace(/\s+/g, " ").trim().slice(0, 60).toUpperCase();
    if (!t) return "";
    const igual = Object.values(ps || {}).map(subclienteDe).find((s) => s && clave(s) === clave(t));
    return igual || t;
}

/** ¿El proyecto es de ese subcliente? (sin filtro → siempre true) */
function esDelSubcliente(p, filtro) { return !filtro || clave(subclienteDe(p)) === clave(filtro); }

module.exports = { subclienteDe, limpiarSubcliente, esDelSubcliente, clave };
