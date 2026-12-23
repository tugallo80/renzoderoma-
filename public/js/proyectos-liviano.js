/**
 * Rubik OS — Lectura liviana de /proyectos  v1
 *
 * db.ref('proyectos').once('value') baja TODO: presupuestos, gantt, cad, producción, chats del agente, fotos…
 * Las pantallas que solo muestran una lista o un resumen usan esto en su lugar:
 *
 *   const todo = await RubikProyectos.leer({ campos: ['presupuesto/items', 'licitaciones'] });
 *   // → { cid: { pid: { nombre, estado, monto_cierre, …(todos los campos simples)…, presupuesto: {items}, licitaciones } } }
 *
 *  - Los campos simples (texto, número, sí/no) de cada proyecto vienen siempre: se leen con la API REST
 *    ?shallow=true, que no baja las ramas de adentro. Una rama NO pedida llega como `true` (existe).
 *  - `campos`: ramas a bajar completas (rutas dentro del proyecto).
 *  - `incluir(p)`: con los campos simples decide si bajar las ramas (por defecto: los no archivados).
 *    Los que no pasan el filtro no aparecen en el resultado.
 *  - RubikProyectos.claves() → { cid: [pid, …] } sin bajar nada más.
 *  - RubikProyectos.snapshot(obj) → objeto con exists/val/forEach/key, para código escrito con snapshots.
 *  - Si algo falla (sin sesión, sin red), hace la lectura completa de siempre: la pantalla nunca queda vacía
 *    por culpa de esto.
 */
(function () {
    if (window.RubikProyectos) return;

    function dbUrl() {
        var o = (window.firebase && firebase.app().options) || {};
        return String(o.databaseURL || '').replace(/\/+$/, '');
    }

    function token() {
        return new Promise(function (ok, mal) {
            if (!firebase.auth) return mal(new Error('sin auth'));
            var u = firebase.auth().currentUser;
            if (u) return u.getIdToken().then(ok, mal);
            var listo = false;
            var corte = setTimeout(function () { if (!listo) { listo = true; mal(new Error('sin sesión')); } }, 6000);
            var quitar = firebase.auth().onAuthStateChanged(function (user) {
                if (listo || !user) return;
                listo = true; clearTimeout(corte); quitar();
                user.getIdToken().then(ok, mal);
            });
        });
    }

    function rest(ruta, tok) {
        var r = ruta.split('/').map(encodeURIComponent).join('/');
        return fetch(dbUrl() + '/' + r + '.json?shallow=true&auth=' + encodeURIComponent(tok)).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status + ' en ' + ruta);
            return res.json();
        });
    }

    async function enParalelo(lista, n, fn) {
        var i = 0;
        var trab = [];
        for (var k = 0; k < Math.min(n, lista.length); k++) {
            trab.push((async function () { while (i < lista.length) { var x = lista[i++]; await fn(x); } })());
        }
        await Promise.all(trab);
    }

    function ponerEn(obj, ruta, valor) {
        var p = ruta.split('/').filter(Boolean);
        var o = obj;
        for (var i = 0; i < p.length - 1; i++) {
            if (!o[p[i]] || typeof o[p[i]] !== 'object') o[p[i]] = {};
            o = o[p[i]];
        }
        if (valor === null || valor === undefined) delete o[p[p.length - 1]];
        else o[p[p.length - 1]] = valor;
    }

    async function clavesConToken(tok) {
        var cids = Object.keys((await rest('proyectos', tok)) || {});
        var out = {};
        await enParalelo(cids, 8, async function (cid) {
            out[cid] = Object.keys((await rest('proyectos/' + cid, tok)) || {});
        });
        return out;
    }

    function completo() {
        return firebase.database().ref('proyectos').once('value').then(function (s) { return s.val() || {}; });
    }

    async function claves() {
        try {
            return await clavesConToken(await token());
        } catch (e) {
            console.warn('[proyectos-liviano] claves: lectura completa', e && e.message);
            var t = await completo(), o = {};
            Object.keys(t).forEach(function (c) { o[c] = Object.keys(t[c] || {}); });
            return o;
        }
    }

    async function leer(opc) {
        opc = opc || {};
        var campos = opc.campos || [];
        var incluir = opc.incluir || function (p) { return p.archivado !== true; };
        try {
            var tok = await token();
            var ks = await clavesConToken(tok);
            var lista = [];
            Object.keys(ks).forEach(function (cid) { ks[cid].forEach(function (pid) { lista.push({ cid: cid, pid: pid }); }); });
            var out = {};
            await enParalelo(lista, 10, async function (x) {
                var p = await rest('proyectos/' + x.cid + '/' + x.pid, tok);
                if (!p || typeof p !== 'object' || !incluir(p)) return;
                await Promise.all(campos.map(function (c) {
                    return firebase.database().ref('proyectos/' + x.cid + '/' + x.pid + '/' + c).once('value')
                        .then(function (s) { ponerEn(p, c, s.val()); });
                }));
                (out[x.cid] = out[x.cid] || {})[x.pid] = p;
            });
            return out;
        } catch (e) {
            console.warn('[proyectos-liviano] lectura completa:', e && e.message);
            var t = await completo(), o = {};
            Object.keys(t).forEach(function (cid) {
                Object.keys(t[cid] || {}).forEach(function (pid) {
                    var p = t[cid][pid];
                    if (p && typeof p === 'object' && incluir(p)) (o[cid] = o[cid] || {})[pid] = p;
                });
            });
            return o;
        }
    }

    function snapshot(valor, key) {
        return {
            key: key === undefined ? null : key,
            val: function () { return valor === undefined ? null : valor; },
            exists: function () { return valor !== null && valor !== undefined && !(typeof valor === 'object' && Object.keys(valor).length === 0); },
            forEach: function (cb) {
                if (!valor || typeof valor !== 'object') return false;
                var ks = Object.keys(valor);
                for (var i = 0; i < ks.length; i++) if (cb(snapshot(valor[ks[i]], ks[i])) === true) return true;
                return false;
            },
            child: function (ruta) {
                var v = valor;
                String(ruta).split('/').filter(Boolean).forEach(function (k) { v = v == null ? undefined : v[k]; });
                return snapshot(v, String(ruta).split('/').pop());
            }
        };
    }

    window.RubikProyectos = { leer: leer, claves: claves, snapshot: snapshot };
})();
