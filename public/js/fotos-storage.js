/**
 * Rubik OS — Fotos a Storage (no a Realtime Database)  v1
 *
 * Problema: muchas pantallas guardan las fotos como data URL base64 dentro de
 * proyectos/{cid}/{pid}/... (presupuesto, cad, producción, tesorería, compras,
 * supervisor de obra…). Cada vez que alguien lee el proyecto, baja todas esas
 * fotos: es la mayor parte de la descarga de la base (y de la factura).
 *
 * Solución: este archivo intercepta set / update / push de la base. Si el valor
 * trae una imagen en data URL (data:image/...;base64,...) bajo /proyectos, la sube
 * a Firebase Storage y en la base guarda la URL de descarga EN EL MISMO CAMPO
 * (si era un texto queda un texto, si era {data, name} queda {data: url, name}).
 * Así los lectores (img src, PDF, IA) siguen funcionando: todos aceptan URL.
 *
 *  - Nombre en Storage: proyectos/{cid}/{pid}/img/{sha256}.{ext}
 *    → la misma foto guardada 10 veces (autoguardado) se sube una sola vez.
 *    Es el mismo nombre que usa tools/fotos-a-storage/migrar.js para las viejas.
 *  - Si la subida falla (sin sesión, sin red, reglas), se guarda como antes
 *    (data URL): nunca se pierde una foto.
 *  - Mientras hay fotos subiendo, las escrituras siguientes esperan su turno para
 *    no llegar desordenadas, y el navegador avisa si se cierra la página.
 *  - Para subir a mano: RubikFotos.subir(dataUrl, 'proyectos/cid/pid/...') → url
 *
 * Va después de firebase-database-compat.js. Carga firebase-storage-compat.js
 * solo si hace falta.
 */
(function () {
    if (window.__rubikFotosStorage) return;
    window.__rubikFotosStorage = true;

    var VERSION_SDK = '9.1.3';
    var MIN_LARGO = 4096;                       // fotos de menos de ~3 KB quedan en la base (íconos)
    var RE_IMG = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,/i;
    var RAIZ = 'proyectos';
    var EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

    var subidas = new Map();                    // dataUrl → Promise<url|null>
    var pendientes = 0;
    var cola = Promise.resolve();

    function esFoto(v) { return typeof v === 'string' && v.length >= MIN_LARGO && RE_IMG.test(v.slice(0, 40)); }

    function rutaDe(ref) {
        try {
            var u = String(ref).replace(/^https?:\/\/[^/]+\/?/, '').replace(/\/+$/, '');
            return u.split('/').filter(Boolean).map(function (s) { return decodeURIComponent(s); }).join('/');
        } catch (e) { return ''; }
    }
    function unir(a, b) { return [a, b].filter(Boolean).join('/').replace(/\/+/g, '/').replace(/^\/|\/$/g, ''); }

    /** Junta las hojas con fotos: [{obj, clave, ruta}] (obj[clave] es el data URL). */
    function buscar(valor, ruta, out, prof) {
        if (prof > 40 || valor === null || typeof valor !== 'object') return;
        Object.keys(valor).forEach(function (k) {
            var v = valor[k];
            var r = unir(ruta, k);
            if (esFoto(v)) { if (r.split('/')[0] === RAIZ) out.push({ obj: valor, clave: k, ruta: r }); }
            else if (v && typeof v === 'object') buscar(v, r, out, prof + 1);
        });
    }

    /** Copia profunda solo de lo que hace falta (no tocar el objeto del que llama). */
    function copiar(v) {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(copiar);
        var o = {}; Object.keys(v).forEach(function (k) { o[k] = copiar(v[k]); }); return o;
    }

    var cargaStorage = null;
    function storage() {
        if (window.firebase && window.firebase.storage) return Promise.resolve(window.firebase.storage());
        if (!cargaStorage) {
            cargaStorage = new Promise(function (ok, mal) {
                var s = document.createElement('script');
                s.src = 'https://www.gstatic.com/firebasejs/' + VERSION_SDK + '/firebase-storage-compat.js';
                s.onload = function () { window.firebase.storage ? ok() : mal(new Error('sin storage')); };
                s.onerror = function () { mal(new Error('no cargó storage')); };
                document.head.appendChild(s);
            });
        }
        return cargaStorage.then(function () { return window.firebase.storage(); });
    }

    function bytesDe(dataUrl) {
        var b = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
        var u = new Uint8Array(b.length);
        for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
        return u;
    }
    function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }

    /** Carpeta de Storage para una ruta de la base: proyectos/{cid}/{pid}/img */
    function carpetaDe(ruta) {
        var p = ruta.split('/');
        var cid = p[1] || '_sin_cliente';
        var pid = p.length > 3 ? p[2] : '_cliente';
        return RAIZ + '/' + cid + '/' + pid + '/img';
    }

    /** Sube un data URL y devuelve su URL de descarga (o null si no se pudo). */
    function subir(dataUrl, ruta) {
        if (subidas.has(dataUrl)) return subidas.get(dataUrl);
        var p = (async function () {
            try {
                var mime = RE_IMG.exec(dataUrl.slice(0, 40))[1].toLowerCase().replace('image/jpg', 'image/jpeg');
                var bytes = bytesDe(dataUrl);
                var hash = hex(await crypto.subtle.digest('SHA-256', bytes)).slice(0, 32);
                var st = await storage();
                try { st.setMaxUploadRetryTime(30000); } catch (e) {}
                var ref = st.ref(carpetaDe(ruta || RAIZ) + '/' + hash + '.' + EXT[mime]);
                try { return await ref.getDownloadURL(); } catch (e) { /* no existe todavía */ }
                await ref.put(bytes, { contentType: mime, cacheControl: 'public, max-age=31536000' });
                return await ref.getDownloadURL();
            } catch (e) {
                console.warn('[fotos-storage] no se pudo subir, queda en la base:', e && e.message);
                subidas.delete(dataUrl);
                return null;
            }
        })();
        subidas.set(dataUrl, p);
        return p;
    }

    /** Devuelve una copia del valor con las fotos ya reemplazadas por URL. */
    async function limpiar(valor, rutaBase) {
        if (esFoto(valor)) {
            if (rutaBase.split('/')[0] !== RAIZ) return valor;
            var u = await subir(valor, rutaBase); return u || valor;
        }
        var hallados = [];
        buscar(valor, rutaBase, hallados, 0);
        if (!hallados.length) return valor;
        var c = copiar(valor);
        var hojas = []; buscar(c, rutaBase, hojas, 0);
        await Promise.all(hojas.map(function (h) {
            return subir(h.obj[h.clave], h.ruta).then(function (u) { if (u) h.obj[h.clave] = u; });
        }));
        return c;
    }

    function tieneFotos(valor, rutaBase) {
        if (esFoto(valor)) return rutaBase.split('/')[0] === RAIZ;
        var h = []; buscar(valor, rutaBase, h, 0); return h.length > 0;
    }

    /** Pone la escritura en la cola: sube las fotos ya (en paralelo) y escribe en orden. */
    function encolar(preparar, escribir) {
        pendientes++;
        var listo = preparar();
        var p = cola.then(function () { return listo; }).then(escribir);
        cola = p.catch(function () {});
        p.then(fin, fin);
        return p;
    }
    function fin() { pendientes--; }

    window.addEventListener('beforeunload', function (e) {
        if (pendientes > 0) { e.preventDefault(); e.returnValue = 'Se están guardando fotos. ¿Salir igual?'; return e.returnValue; }
    });

    function instalar() {
        var proto = window.firebase.database.Reference.prototype;
        var setOrig = proto.set, updateOrig = proto.update, pushOrig = proto.push;

        proto.set = function (valor, onComplete) {
            var ruta = rutaDe(this), ref = this;
            if (pendientes === 0 && !tieneFotos(valor, ruta)) return setOrig.apply(this, arguments);
            return encolar(function () { return limpiar(valor, ruta); },
                function (v) { return setOrig.call(ref, v, onComplete); });
        };

        proto.update = function (valores, onComplete) {
            var ruta = rutaDe(this), ref = this;
            if (pendientes === 0 && !tieneFotos(valores, ruta)) return updateOrig.apply(this, arguments);
            return encolar(async function () {
                if (!valores || typeof valores !== 'object') return valores;
                var o = {};
                await Promise.all(Object.keys(valores).map(async function (k) { o[k] = await limpiar(valores[k], unir(ruta, k)); }));
                return o;
            }, function (v) { return updateOrig.call(ref, v, onComplete); });
        };

        proto.push = function (valor, onComplete) {
            if (valor === undefined || valor === null) return pushOrig.apply(this, arguments);
            var ruta = rutaDe(this);
            if (pendientes === 0 && !tieneFotos(valor, unir(ruta, 'x'))) return pushOrig.apply(this, arguments);
            var padre = this;
            var hijo = pushOrig.call(this);           // solo genera la clave, no escribe
            // Como el push original: la promesa termina con la referencia nueva (sin .then propio).
            var p = hijo.set(valor, onComplete).then(function () { return padre.child(hijo.key); });
            hijo.then = p.then.bind(p);
            hijo.catch = p.catch.bind(p);
            return hijo;
        };
    }

    window.RubikFotos = {
        subir: function (dataUrl, ruta) { return subir(dataUrl, ruta || RAIZ).then(function (u) { return u || dataUrl; }); },
        limpiar: limpiar,
        esFoto: esFoto,
        pendientes: function () { return pendientes; }
    };

    (function esperar(n) {
        if (!window.firebase || !window.firebase.database || !window.firebase.database.Reference) {
            if (n > 200) return;
            return setTimeout(function () { esperar(n + 1); }, 25);
        }
        try { instalar(); } catch (e) { console.warn('[fotos-storage] no se instaló:', e); }
    })(0);
})();
