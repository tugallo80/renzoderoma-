/**
 * ORDENAR el presupuesto (16/12) — la lógica del botón "Mover" de la app, para el conector (proponer_ordenar →
 * confirmar_propuesta) y para aplicar_al_presupuesto (respeta el orden del borrador).
 *
 * Reglas:
 *   - Solo se reordenan las filas de UNA versión (la de trabajo o version_id), y solo dentro de las posiciones que esa
 *     versión ya ocupa: las filas de otras versiones y los huecos no se mueven. Precios e ids no cambian.
 *   - Lo que apunta a un ítem por POSICIÓN se reubica para que siga apuntando al mismo ítem: licitaciones (tareas
 *     originIdx / item / item_idx), cronograma (gantt/items/{n}) y artes de producción (artes_data/{n}).
 *
 * Movimientos (en orden):
 *   ítem      {item, capitulo?, debajo_de?, arriba_de?, posicion?: "inicio"|"fin"}   item/debajo_de/arriba_de: id o n
 *   capítulo  {capitulo, debajo_de_capitulo: <capítulo> | "inicio"}                  capitulo: id, n o nombre
 */
const V = require("../agente/compartido/versiones.js");

class ErrorOrden extends Error {}
const falla = (m) => { throw new ErrorOrden(m); };
const esCap = (x) => !!x && x.type === "chapter";

/** Las filas de la versión vid como bloques: { sueltos: [fila], capitulos: [{cap: fila, items: [fila]}] }, fila = {n, item}. */
function bloques(items, vid) {
    const vids = V.vids(items);
    const out = { sueltos: [], capitulos: [] };
    let actual = null;
    items.forEach((x, n) => {
        if (!x || vids[n] !== vid || x.type === "hueco") return;
        if (esCap(x)) { actual = { cap: { n, item: x }, items: [] }; out.capitulos.push(actual); return; }
        (actual ? actual.items : out.sueltos).push({ n, item: x });
    });
    return out;
}
const aplanar = (b) => b.sueltos.concat(...b.capitulos.map((c) => [c.cap].concat(c.items)));

function buscarFila(b, ref, que) {
    const r = String(ref == null ? "" : ref).trim();
    if (!r) falla(`${que}: falta el ítem`);
    for (const lista of [b.sueltos].concat(b.capitulos.map((c) => c.items))) {
        const k = lista.findIndex((f) => (f.item.id && f.item.id === r) || String(f.n) === r);
        if (k >= 0) return { lista, k, fila: lista[k] };
    }
    if (b.capitulos.some((c) => (c.cap.item.id && c.cap.item.id === r) || String(c.cap.n) === r)) falla(`${que}: ${r} es un capítulo, no un ítem`);
    falla(`${que}: no hay un ítem ${r} en esta versión`);
}
function buscarCap(b, ref, que) {
    const r = String(ref == null ? "" : ref).trim();
    if (!r) falla(`${que}: falta el capítulo`);
    let k = b.capitulos.findIndex((c) => (c.cap.item.id && c.cap.item.id === r) || String(c.cap.n) === r);
    if (k < 0) {
        const nom = (t) => String(t || "").trim().toLowerCase();
        const iguales = b.capitulos.map((c, i) => (nom(c.cap.item.name) === nom(r) ? i : -1)).filter((i) => i >= 0);
        if (iguales.length > 1) falla(`${que}: hay ${iguales.length} capítulos «${r}»: usá su id o n`);
        k = iguales.length ? iguales[0] : -1;
    }
    if (k < 0) falla(`${que}: no hay un capítulo ${r} en esta versión`);
    return k;
}

/** Aplica los movimientos sobre los bloques (en memoria). Devuelve la lista de textos de lo hecho. */
function mover(b, movimientos) {
    const hechos = [];
    (movimientos || []).forEach((m, i) => {
        const que = `movimiento ${i + 1}`;
        if (!m || typeof m !== "object") falla(`${que}: inválido`);
        if (m.item == null) {
            // capítulo entero (con sus ítems)
            if (m.capitulo == null || m.debajo_de_capitulo == null) falla(`${que}: para un ítem, "item"; para un capítulo, "capitulo" y "debajo_de_capitulo"`);
            const k = buscarCap(b, m.capitulo, que);
            const bloque = b.capitulos.splice(k, 1)[0];
            if (String(m.debajo_de_capitulo).trim().toLowerCase() === "inicio") b.capitulos.unshift(bloque);
            else {
                let t;
                try { t = buscarCap(b, m.debajo_de_capitulo, que); } catch (e) { b.capitulos.splice(k, 0, bloque); throw e; }
                b.capitulos.splice(t + 1, 0, bloque);
            }
            hechos.push(`capítulo «${bloque.cap.item.name || ""}» ${String(m.debajo_de_capitulo).toLowerCase() === "inicio" ? "al inicio" : "debajo de «" + (b.capitulos[b.capitulos.indexOf(bloque) - 1].cap.item.name || "") + "»"}`);
            return;
        }
        const o = buscarFila(b, m.item, que);
        const fila = o.fila;
        if (m.debajo_de != null && String(m.debajo_de) === String(m.item)) falla(`${que}: debajo_de no puede ser el mismo ítem`);
        if (m.arriba_de != null && String(m.arriba_de) === String(m.item)) falla(`${que}: arriba_de no puede ser el mismo ítem`);
        o.lista.splice(o.k, 1);
        const devolver = () => o.lista.splice(o.k, 0, fila);
        try {
            const capDe = (lista) => b.capitulos.find((c) => c.items === lista);
            if (m.debajo_de != null || m.arriba_de != null) {
                const t = buscarFila(b, m.debajo_de != null ? m.debajo_de : m.arriba_de, que);
                if (m.capitulo != null) {
                    const kc = buscarCap(b, m.capitulo, que);
                    if (b.capitulos[kc].items !== t.lista) falla(`${que}: ${m.debajo_de != null ? m.debajo_de : m.arriba_de} no está en el capítulo ${m.capitulo}`);
                }
                t.lista.splice(m.debajo_de != null ? t.k + 1 : t.k, 0, fila);
                const c = capDe(t.lista);
                hechos.push(`«${fila.item.desc || ""}» ${m.debajo_de != null ? "debajo" : "arriba"} de «${t.fila.item.desc || ""}»${c ? ` (${c.cap.item.name || ""})` : ""}`);
            } else {
                const pos = m.posicion == null ? "fin" : String(m.posicion).toLowerCase();
                if (!["inicio", "fin"].includes(pos)) falla(`${que}: posicion "inicio" o "fin"`);
                let lista;
                if (m.capitulo != null) lista = b.capitulos[buscarCap(b, m.capitulo, que)].items;
                else if (m.posicion != null) lista = o.lista;
                else falla(`${que}: indicá capitulo, debajo_de, arriba_de o posicion`);
                if (pos === "inicio") lista.unshift(fila); else lista.push(fila);
                const c = capDe(lista);
                hechos.push(`«${fila.item.desc || ""}» al ${pos === "inicio" ? "inicio" : "final"} de ${c ? "«" + (c.cap.item.name || "") + "»" : "los ítems sin capítulo"}`);
            }
        } catch (e) { devolver(); throw e; }
    });
    return hechos;
}

/**
 * Planea los movimientos sobre la versión vid. Devuelve { orden: [n viejo en el orden nuevo], slots: [posiciones de la
 * versión], mapa: {n viejo: n nuevo} (solo lo que cambia), hechos, bloques } o lanza ErrorOrden con el motivo.
 */
function planear(items, vid, movimientos) {
    const b = bloques(items, vid);
    const slots = aplanar(b).map((f) => f.n);   // ya en orden ascendente
    const hechos = mover(b, movimientos);
    const orden = aplanar(b).map((f) => f.n);
    const mapa = {};
    orden.forEach((nViejo, k) => { if (nViejo !== slots[k]) mapa[nViejo] = slots[k]; });
    return { orden, slots, mapa, hechos, bloques: b };
}

/** La lista de ítems con el orden nuevo (otras versiones y huecos en su lugar). versionada: sella version_id en lo movido. */
function reordenar(items, plan, vid, versionada) {
    const nuevos = items.slice();
    plan.orden.forEach((nViejo, k) => {
        const x = items[nViejo];
        nuevos[plan.slots[k]] = versionada && x && !x.version_id ? Object.assign({}, x, { version_id: vid }) : x;
    });
    return nuevos;
}

/** El orden resultante, para mostrarle al dueño: capítulos con sus ítems y su n nuevo. */
function vistaPrevia(plan) {
    const nuevo = (nViejo) => plan.slots[plan.orden.indexOf(nViejo)];
    const fila = (f) => `n ${nuevo(f.n)} «${f.item.desc || "Sin nombre"}»`;
    const out = [];
    if (plan.bloques.sueltos.length) out.push({ capitulo: "(sin capítulo)", items: plan.bloques.sueltos.map(fila) });
    plan.bloques.capitulos.forEach((c) => out.push({ capitulo: `n ${nuevo(c.cap.n)} ${c.cap.item.name || ""}`, items: c.items.map(fila) }));
    return out;
}

const NODOS_REF = (base) => [`${base}/licitaciones`, `${base}/gantt/items`, `${base}/artes_data`];
const RUTAS_REF = [/^proyectos\/[^/]+\/[^/]+\/(licitaciones|gantt\/items|artes_data)(\/|$)/];

/** Lee lo que apunta por posición (para el respaldo y para reubicarlo). */
async function leerReferencias(almacen, base) {
    const [lic, gantt, artes] = await Promise.all(NODOS_REF(base).map((r) => almacen.leer(r)));
    return { licitaciones: lic || null, gantt_items: gantt || null, artes_data: artes || null };
}

/** Cambios (ruta → valor) para que licitaciones, cronograma y artes sigan apuntando al mismo ítem tras mover. */
function cambiosReferencias(base, refs, mapa) {
    const m = {};
    if (!Object.keys(mapa).length) return m;
    const nuevoN = (v) => {
        if (v == null || v === "" || typeof v === "boolean") return null;
        const s = String(v);
        if (!/^\d+$/.test(s) || mapa[Number(s)] == null) return null;
        return typeof v === "number" ? mapa[Number(s)] : String(mapa[Number(s)]);
    };
    Object.keys(refs.licitaciones || {}).forEach((lid) => {
        const l = refs.licitaciones[lid];
        if (!l || typeof l !== "object" || !l.tareas || typeof l.tareas !== "object") return;
        Object.keys(l.tareas).forEach((k) => {
            const t = l.tareas[k];
            if (!t || typeof t !== "object") return;
            ["originIdx", "item", "item_idx"].forEach((c) => { const v = nuevoN(t[c]); if (v != null) m[`${base}/licitaciones/${lid}/tareas/${k}/${c}`] = v; });
        });
    });
    // nodos con la posición como clave: se reescriben enteros
    [["gantt_items", `${base}/gantt/items`], ["artes_data", `${base}/artes_data`]].forEach(([k, ruta]) => {
        const nodo = refs[k];
        if (!nodo || typeof nodo !== "object") return;
        const claves = Array.isArray(nodo) ? nodo.map((_, i) => String(i)) : Object.keys(nodo);
        if (!claves.some((c) => /^\d+$/.test(c) && mapa[Number(c)] != null)) return;
        const nuevo = {};
        claves.forEach((c) => {
            const v = nodo[c];
            if (v == null) return;
            const n = /^\d+$/.test(c) && mapa[Number(c)] != null ? String(mapa[Number(c)]) : c;
            nuevo[n] = v;
        });
        m[ruta] = nuevo;
    });
    return m;
}

/**
 * Movimientos para que el presupuesto quede en el orden del borrador (aplicar_al_presupuesto): cada ítem del borrador
 * justo debajo del anterior de su capítulo; el primero, en su capítulo (si ya estaba ahí no se toca; si no, al final),
 * o debajo del ítem del presupuesto que marcó debajo_de.
 */
function movimientosDelBorrador(borrador, items, vid, aplicados) {
    const b = bloques(items, vid);
    const filaDe = (id) => { try { return buscarFila(b, id, "x"); } catch (e) { return null; } };
    const capDeId = (id) => b.capitulos.findIndex((c) => c.cap.item.id === id);
    const movs = [];
    (borrador.capitulos || []).forEach((c) => {
        let prev = null;
        const kc = capDeId(c.id);
        (c.items || []).forEach((it) => {
            if (!it || !it.id || !aplicados.has(it.id) || !filaDe(it.id)) return;
            // anclado a un ítem del presupuesto: va allá y no arrastra a los que siguen en el borrador
            if (it.debajo_de && filaDe(it.debajo_de) && !aplicados.has(it.debajo_de)) { movs.push({ item: it.id, debajo_de: it.debajo_de }); return; }
            if (prev) movs.push({ item: it.id, debajo_de: prev });
            else if (kc >= 0) {
                const f = filaDe(it.id);
                if (b.capitulos[kc].items !== f.lista) movs.push({ item: it.id, capitulo: c.id, posicion: "fin" });
            }
            prev = it.id;
        });
    });
    return movs;
}

/** Posiciones de los capítulos vacíos: después de ellos, en su versión, no hay ningún ítem antes del próximo capítulo. */
function capitulosVacios(items) {
    const vids = V.vids(items);
    const vacios = new Set();
    items.forEach((x, i) => {
        if (!esCap(x)) return;
        for (let j = i + 1; j < items.length; j++) {
            const y = items[j];
            if (!y || vids[j] !== vids[i] || y.type === "hueco") continue;
            if (esCap(y)) break;
            return;
        }
        vacios.add(i);
    });
    return vacios;
}

/** Capítulo de la versión vid por id, n o nombre → {cap: {n, item}, items: [{n, item}]} (ErrorOrden si no está o es ambiguo). */
function capitulo(items, vid, ref, que) {
    const b = bloques(items, vid);
    return b.capitulos[buscarCap(b, ref, que || "capitulo")];
}

module.exports = { capitulosVacios, capitulo, planear, reordenar, vistaPrevia, leerReferencias, cambiosReferencias, movimientosDelBorrador, bloques, ErrorOrden, RUTAS_REF };
