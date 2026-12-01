/**
 * Espacios de Rubik OS (01/12): "rubik" (el taller y sus clientes) y "sociedad" (Sociedad Rubik × Strativa: sus clientes,
 * proyectos, requerimientos y cotizaciones). El taller produce igual para los dos.
 *
 * Campo: `espacio` = "rubik" | "sociedad", en clientes/{cid}, proyectos/{cid}/{pid}, requerimientos/{id} y
 * proyectos/{cid}/{pid}/agente/conversaciones_meta/{conv} (las cotizaciones). Sin el campo = "rubik" (todo lo anterior).
 * El proyecto hereda el del cliente; la cotización, el del proyecto; el requerimiento, el de su cliente (o el que se dé).
 * Deja preparado separar resultados por espacio (finanzas.calcular devuelve `espacio`).
 */
const ESPACIOS = ["rubik", "sociedad"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const valido = (e) => (ESPACIOS.includes(e) ? e : null);
/** Espacio efectivo: el propio, o el heredado, o "rubik". */
function espacioDe(...niveles) {
    for (const n of niveles) { const e = n && typeof n === "object" ? valido(n.espacio) : valido(n); if (e) return e; }
    return "rubik";
}

/** Espacio de un proyecto leyendo la base (proyecto → cliente). */
async function espacioProyecto(almacen, cid, pid) {
    if (!ID.test(String(cid || ""))) return "rubik";
    const [p, c] = await Promise.all([
        ID.test(String(pid || "")) ? almacen.leer(`proyectos/${cid}/${pid}/espacio`).catch(() => null) : null,
        almacen.leer(`clientes/${cid}/espacio`).catch(() => null),
    ]);
    return espacioDe(p, c);
}

module.exports = { ESPACIOS, espacioDe, espacioProyecto, valido };
