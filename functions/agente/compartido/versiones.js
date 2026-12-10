/**
 * versiones.js — VERSIONES del presupuesto (V1 – Original, V2 – Aprobada…). UNA sola lógica para la pantalla y el servidor.
 * Copia idéntica en functions/agente/compartido/versiones.js (tools/agente: "npm run sincronizar").
 *
 * Modelo (no se reestructura el árbol ni se mueven ítems: licitaciones y producción apuntan por posición/id):
 *   proyectos/{cid}/{pid}/presupuesto/versiones/{vid} = { nombre, fecha, nota?, estado, orden? }
 *     estado: borrador | activa | aprobada | archivada
 *   cada capítulo e ítem de presupuesto/items lleva version_id. Un ítem sin version_id es de la versión de su capítulo;
 *   sin capítulo (o capítulo sin version_id), de "v1". Un presupuesto sin versiones = una V1 "virtual" activa: todo
 *   funciona igual que antes (nada cambia de total).
 *
 * Reglas:
 *   - Hay a lo sumo UNA versión que suma (activa o aprobada). Si hay aprobada, ésa es la versión de TRABAJO de todo el
 *     proyecto (licitaciones, producción, compras, cronograma, cliente, trabajador, dashboards); si no, la activa.
 *   - Aprobar archiva las demás (no se borran).
 *   - El ojo (activo: false) de cada ítem sigue igual dentro de su versión.
 *
 *   Versiones.lista(versiones, items?)     → [{id, nombre, fecha, nota, estado, orden, virtual?}] ordenadas
 *   Versiones.deTrabajo(versiones)          → id de la aprobada, si no de la activa, si no "v1"
 *   Versiones.vids(items)                   → versión de cada fila (mismo largo e índices que items)
 *   Versiones.filas(items, vid)             → [{n, item}] filas (capítulos e ítems) de esa versión, con su posición real
 *   Versiones.enTrabajo(pres)               → { vid, version, filas: [{n, item}], vids } de la versión de trabajo
 *   Versiones.total(items, vid)             → total de esa versión (ítems prendidos, cant × pu)
 *   Versiones.capitulos(items, vid)         → [{n, nombre, total}] totales por capítulo
 *   Versiones.resumen(pres)                 → { de_trabajo, versiones: [{id, nombre, estado, total, fecha}] }
 *   Versiones.etiqueta(v) / encabezado(v)   → "V2 – Aprobada" / "Versión: V2 – Aprobada · 2026-12-10"
 *   Versiones.nuevoId(versiones)            → "v2", "v3"…
 *   Versiones.duplicarFilas(items, vid, nuevoVid, nuevoIdItem) → filas nuevas (copias con ids nuevos) para agregar al final
 *   Versiones.activar(versiones, vid) / aprobar(versiones, vid) → versiones nuevas (o lanza Error con el motivo)
 */
(function (global) {
    'use strict';

    var V1 = 'v1';
    var ESTADOS = ['borrador', 'activa', 'aprobada', 'archivada'];
    var NOMBRE_ESTADO = { borrador: 'Borrador', activa: 'Activa', aprobada: 'Aprobada', archivada: 'Archivada' };

    function r2(x) { return Math.round((Number(x) || 0) * 100) / 100; }
    function num(v) { var n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) ? n : 0; }
    function clon(x) { return JSON.parse(JSON.stringify(x)); }

    /** Items de Firebase (array u objeto {0:…,1:…}) como array, SIN cambiar posiciones (los huecos quedan null). */
    function comoLista(items) {
        if (!items) return [];
        if (Array.isArray(items)) return items;
        var max = -1;
        Object.keys(items).forEach(function (k) { if (/^\d+$/.test(k)) max = Math.max(max, Number(k)); });
        var a = [];
        for (var i = 0; i <= max; i++) a.push(items[i] != null ? items[i] : null);
        return a;
    }

    function esCapitulo(x) { return !!x && x.type === 'chapter'; }

    function vids(items) {
        var lista = comoLista(items), actual = V1;
        return lista.map(function (x) {
            if (!x) return null;
            if (esCapitulo(x)) { actual = x.version_id || V1; return actual; }
            return x.version_id || actual;
        });
    }

    function lista(versiones, items) {
        var vs = [];
        Object.keys(versiones || {}).forEach(function (id) {
            var v = versiones[id];
            if (!v || typeof v !== 'object') return;
            vs.push({ id: id, nombre: String(v.nombre || id.toUpperCase()), fecha: v.fecha || null, nota: v.nota || '',
                estado: ESTADOS.indexOf(v.estado) >= 0 ? v.estado : 'borrador', orden: v.orden != null ? Number(v.orden) : null,
                aprobada_en: v.aprobada_en || null });
        });
        var hayV1 = vs.some(function (v) { return v.id === V1; });
        var usaV1 = !items || vids(items).some(function (x) { return x === V1; });
        if (!hayV1 && (usaV1 || !vs.length)) {
            var suma = vs.some(function (v) { return v.estado === 'activa' || v.estado === 'aprobada'; });
            vs.push({ id: V1, nombre: 'V1 – Original', fecha: null, nota: '', estado: suma ? 'borrador' : 'activa', orden: 0, virtual: true });
        }
        var n = function (id) { var m = /^v(\d+)$/.exec(id); return m ? Number(m[1]) : 9999; };
        vs.sort(function (a, b) {
            var oa = a.orden != null ? a.orden : n(a.id), ob = b.orden != null ? b.orden : n(b.id);
            return oa - ob || String(a.id).localeCompare(String(b.id));
        });
        return vs;
    }

    function buscar(versiones, vid, items) {
        var vs = lista(versiones, items);
        for (var i = 0; i < vs.length; i++) if (vs[i].id === vid) return vs[i];
        return null;
    }

    function deTrabajo(versiones, items) {
        var vs = lista(versiones, items), ap = null, ac = null;
        vs.forEach(function (v) { if (v.estado === 'aprobada' && !ap) ap = v.id; if (v.estado === 'activa' && !ac) ac = v.id; });
        return ap || ac || (vs.some(function (v) { return v.id === V1; }) ? V1 : (vs[0] ? vs[0].id : V1));
    }
    function aprobada(versiones) {
        var vs = lista(versiones);
        for (var i = 0; i < vs.length; i++) if (vs[i].estado === 'aprobada') return vs[i].id;
        return null;
    }

    function filas(items, vid) {
        var l = comoLista(items), v = vids(l), out = [];
        l.forEach(function (x, n) { if (x && v[n] === vid) out.push({ n: n, item: x }); });
        return out;
    }

    function totalItem(x) { return num(x.cant) * num(x.pu); }

    function total(items, vid) {
        var t = 0;
        filas(items, vid).forEach(function (f) { if (!esCapitulo(f.item) && f.item.activo !== false) t += totalItem(f.item); });
        return r2(t);
    }

    function capitulos(items, vid) {
        var out = [], cur = null;
        filas(items, vid).forEach(function (f) {
            if (esCapitulo(f.item)) { cur = { n: f.n, nombre: String(f.item.name || 'CAPÍTULO'), total: 0, items: 0 }; out.push(cur); return; }
            if (!cur) { cur = { n: null, nombre: 'SIN CAPÍTULO', total: 0, items: 0 }; out.push(cur); }
            cur.items++;
            if (f.item.activo !== false) cur.total = r2(cur.total + totalItem(f.item));
        });
        return out;
    }

    function enTrabajo(pres) {
        pres = pres || {};
        var items = comoLista(pres.items), vid = deTrabajo(pres.versiones, items);
        return { vid: vid, version: buscar(pres.versiones, vid, items), filas: filas(items, vid), vids: vids(items) };
    }

    /** ¿La fila n es de la versión de trabajo? (para los módulos que recorren items con su índice) */
    function filtroTrabajo(pres) {
        var t = enTrabajo(pres);
        return function (n) { return t.vids[n] === t.vid; };
    }

    function resumen(pres) {
        pres = pres || {};
        var items = comoLista(pres.items), dt = deTrabajo(pres.versiones, items);
        return { de_trabajo: dt, versiones: lista(pres.versiones, items).map(function (v) {
            return { id: v.id, nombre: v.nombre, estado: v.estado, fecha: v.fecha, nota: v.nota || undefined, total: total(items, v.id), de_trabajo: v.id === dt || undefined };
        }) };
    }

    function etiqueta(v) {
        if (!v) return '';
        var n = String(v.nombre || v.id || '').trim();
        if (v.estado === 'aprobada' && !/aprob/i.test(n)) n += ' (aprobada)';
        return n;
    }
    function encabezado(v, fecha) {
        if (!v) return '';
        var f = fecha || v.fecha;
        var fs = typeof f === 'number' ? new Date(f - 4 * 3600 * 1000).toISOString().slice(0, 10) : (f ? String(f).slice(0, 10) : '');
        return 'Versión: ' + etiqueta(v) + (fs ? ' · ' + fs : '');
    }
    /** Para nombres de archivo: "V2 Aprobada" (sin guiones raros). */
    function paraArchivo(v) {
        return etiqueta(v).replace(/[–—]/g, ' ').replace(/[()]/g, ' ').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
    }

    function nuevoId(versiones) {
        var max = 1;
        Object.keys(versiones || {}).forEach(function (id) { var m = /^v(\d+)$/.exec(id); if (m) max = Math.max(max, Number(m[1])); });
        return 'v' + (max + 1);
    }

    /** Copia los capítulos e ítems de la versión vid (en su orden) con ids nuevos y version_id = nuevoVid. */
    function duplicarFilas(items, vid, nuevoVid, nuevoIdItem) {
        return filas(items, vid).map(function (f) {
            var c = clon(f.item);
            c.version_id = nuevoVid;
            if (c.id || !esCapitulo(c)) c.id = nuevoIdItem();
            // lo que ata el ítem a una licitación, producción o compra de la versión vieja no se copia
            ['prod_resp', 'print_resp', 'prod_status', 'print_status', 'prod_entrega', 'print_entrega', 'prod_apu', 'prod_apu_ia', 'op_images', 'proceso_ia', 'compras_requeridas'].forEach(function (k) { delete c[k]; });
            if (c.agente) delete c.agente.aplicado;
            return c;
        });
    }

    function conEstados(versiones, items) {
        var out = {};
        lista(versiones, items).forEach(function (v) {
            var o = { nombre: v.nombre, fecha: v.fecha || null, estado: v.estado };
            if (v.nota) o.nota = v.nota;
            if (v.orden != null) o.orden = v.orden;
            if (v.aprobada_en) o.aprobada_en = v.aprobada_en;
            out[v.id] = o;
        });
        return out;
    }

    /** La versión vid pasa a ser la que suma (activa). Con una aprobada, no: hay que aprobar la nueva. */
    function activar(versiones, vid, items) {
        var vs = conEstados(versiones, items);
        if (!vs[vid]) throw new Error('No existe la versión ' + vid);
        if (vs[vid].estado === 'aprobada' || vs[vid].estado === 'activa') return vs;
        var ap = Object.keys(vs).filter(function (k) { return vs[k].estado === 'aprobada'; })[0];
        if (ap) throw new Error('Ya hay una versión aprobada (' + vs[ap].nombre + '): para cambiarla, aprobá la otra versión.');
        Object.keys(vs).forEach(function (k) { if (vs[k].estado === 'activa') vs[k].estado = 'borrador'; });
        vs[vid].estado = 'activa';
        return vs;
    }

    /** Aprueba vid: queda aprobada (la de trabajo de todo el proyecto) y las demás se archivan (no se borran). */
    function aprobar(versiones, vid, items, ahora) {
        var vs = conEstados(versiones, items);
        if (!vs[vid]) throw new Error('No existe la versión ' + vid);
        Object.keys(vs).forEach(function (k) { if (k !== vid) vs[k].estado = 'archivada'; });
        vs[vid].estado = 'aprobada';
        vs[vid].aprobada_en = ahora || Date.now();
        return vs;
    }

    var api = {
        V1: V1, ESTADOS: ESTADOS, NOMBRE_ESTADO: NOMBRE_ESTADO,
        comoLista: comoLista, vids: vids, lista: lista, buscar: buscar, deTrabajo: deTrabajo, aprobada: aprobada,
        filas: filas, total: total, capitulos: capitulos, enTrabajo: enTrabajo, filtroTrabajo: filtroTrabajo, resumen: resumen,
        etiqueta: etiqueta, encabezado: encabezado, paraArchivo: paraArchivo, nuevoId: nuevoId, duplicarFilas: duplicarFilas,
        conEstados: conEstados, activar: activar, aprobar: aprobar,
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.Versiones = api;
})(typeof window !== 'undefined' ? window : globalThis);
