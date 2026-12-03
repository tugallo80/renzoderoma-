/**
 * Dar de BAJA registros de la base de precios que no tienen reemplazo (materiales o mano de obra inventados o que ya no
 * existen). Decisión del dueño (03/12): la base se limpia con lo real; lo que no tiene equivalente real se da de baja.
 *
 * Solo con el OK del dueño (lo valida quien llama: la herramienta borrar_de_base con dueño:<id>, o kayApi con rol dueño).
 * Nada se pierde del todo: cada registro va COMPLETO a base_datos/historial_cambios (`borrado`), y también las equivalencias
 * y precios por proveedor que apuntaban a él. Una mano de obra que todavía usa la receta de un material no se borra.
 */
const { resolverClave } = require("../agente/claves");

const NODOS = ["materiales", "mano_obra"];

async function darDeBaja(almacen, b, por, extra) {
    const nodo = NODOS.includes(b && b.nodo) ? b.nodo : "materiales";
    const pedidas = Array.isArray(b && b.claves) ? b.claves : [];
    if (!pedidas.length) throw Object.assign(new Error("Faltan las claves a dar de baja (las de buscar_base)."), { status: 400 });
    if (pedidas.length > 30) throw Object.assign(new Error("Máximo 30 por vez."), { status: 400 });
    const motivo = String((b && b.motivo) || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (motivo.length < 3) throw Object.assign(new Error("Falta el motivo (ej. «inventado, no existe en el mercado»)."), { status: 400 });
    const [dic, equivs, provs, mats] = await Promise.all([almacen.leer(`base_datos/${nodo}`), almacen.leer("base_datos/equivalencias_vw"),
        almacen.leer("base_datos/proveedores"), nodo === "mano_obra" ? almacen.leer("base_datos/materiales") : null]);
    const claves = [...new Set(pedidas.map((k) => {
        const r = resolverClave(dic || {}, k);
        if (!r.existe) throw Object.assign(new Error(`No existe en ${nodo} la clave «${k}» (usá la de buscar_base).`), { status: 404 });
        return r.clave;
    }))];
    if (nodo === "mano_obra") {
        const usadas = claves.map((k) => [k, Object.entries(mats || {}).filter(([, v]) => v && Array.isArray(v.mo_receta) && v.mo_receta.some((p) => p && p.mo === k)).map(([mk]) => mk)])
            .filter(([, u]) => u.length);
        if (usadas.length) throw Object.assign(new Error("Esa mano de obra está en la receta de: " + usadas.map(([k, u]) => `${k} → ${u.slice(0, 5).join(", ")}`).join("; ")
            + ". Cambiá esas recetas primero."), { status: 409 });
    }
    const ahora = almacen.ahora(), m = {}, borrados = [];
    for (const k of claves) {
        const v = dic[k];
        const eqs = nodo === "materiales" ? Object.entries(equivs || {}).filter(([, e]) => e && e.material === k) : [];
        const pvs = nodo === "materiales" ? Object.entries(provs || {}).filter(([, p]) => p && p.materiales && p.materiales[k]) : [];
        m[`base_datos/${nodo}/${k}`] = null;
        eqs.forEach(([ek]) => { m[`base_datos/equivalencias_vw/${ek}`] = null; });
        pvs.forEach(([pk]) => { m[`base_datos/proveedores/${pk}/materiales/${k}`] = null; });
        m[`base_datos/historial_cambios/${almacen.nuevaClave()}`] = Object.assign({ ruta: `base_datos/${nodo}/${k}`, que: `dado de baja sin reemplazo: ${motivo}`,
            borrado: JSON.parse(JSON.stringify(v)),
            equivalencias_quitadas: eqs.length ? Object.fromEntries(eqs.map(([ek, e]) => [ek, e])) : null,
            precios_proveedor_quitados: pvs.length ? Object.fromEntries(pvs.map(([pk, p]) => [pk, p.materiales[k]])) : null,
            fecha: ahora, por }, extra || {});
        borrados.push({ clave: k, n: v.n || null, u: v.u || null, p: v.p != null ? v.p : null, equivalencias_quitadas: eqs.length, precios_proveedor_quitados: pvs.length });
    }
    await almacen.actualizarVarios(m);
    return { ok: true, nodo, dados_de_baja: borrados, nota: "Cada uno quedó completo en base_datos/historial_cambios: se puede recuperar." };
}

module.exports = { darDeBaja, NODOS };
