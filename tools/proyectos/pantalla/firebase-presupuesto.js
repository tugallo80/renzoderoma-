// Firebase compat FALSO para probar presupuesto.html sin la base real (solo pruebas, datos inventados).
// Se basa en tools/agente/pantalla/firebase-falso.js y agrega lo que usa el presupuesto (auth, exists, storage).
(function () {
    var f = window.firebase, refOrig = f.database().ref;
    function envolver(o, ruta) {
        var once = o.once;
        o.once = function () { return once().then(function (s) { s.exists = function () { return s.val() != null; }; s.child = function (k) { var v = s.val(); return { val: function () { return v && v[k] != null ? v[k] : null; }, exists: function () { return !!(v && v[k] != null); } }; }; return s; }); };
        var on = o.on;
        o.on = function (ev, fn, err) { return on(ev, function (s) { s.exists = function () { return s.val() != null; }; fn(s); }, err); };
        o.orderByChild = o.orderByKey = o.limitToFirst = o.equalTo = o.startAt = o.endAt = function () { return o; };
        var child = o.child; o.child = function (k) { return envolver(child(k), ruta + '/' + k); };
        o.parent = null; o.toString = function () { return ruta; };
        return o;
    }
    var database = function () { return { ref: function (r) { return envolver(refOrig(r), String(r || '')); }, goOnline: function () {}, goOffline: function () {} }; };
    database.ServerValue = { TIMESTAMP: { '.sv': 'timestamp' }, increment: function (n) { return n; } };
    database.Reference = function () {}; database.Query = function () {};
    var usuario = { uid: 'renzo', email: 'prueba@ejemplo.test', getIdToken: function () { return Promise.resolve('token-falso'); } };
    var auth = function () { return { currentUser: usuario, onAuthStateChanged: function (cb) { setTimeout(function () { cb(usuario); }, 0); return function () {}; }, signOut: function () { return Promise.resolve(); } }; };
    var storage = function () { return { ref: function () { var r = { child: function () { return r; }, put: function () { return Promise.resolve({ ref: r }); }, getDownloadURL: function () { return Promise.resolve('https://x/y.png'); } }; return r; } }; };
    window.firebase = { apps: [1], initializeApp: function () {}, database: database, auth: auth, storage: storage, app: function () { return {}; } };
})();
