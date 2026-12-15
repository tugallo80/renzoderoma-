// Registra el service worker del hub SOLO para "Compartir → Rubik" (scope /compartir/).
// No cachea nada; ver /compartir/sw-hub.js. Va solo en páginas del hub (no en las de clientes).
if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
        // (15/12) el SW del portal de clientes quedaba registrado en "/" y se adueñaba del hub: se da de baja acá
        navigator.serviceWorker.getRegistrations().then(function (rs) {
            rs.forEach(function (r) {
                var w = r.active || r.waiting || r.installing;
                if (r.scope === location.origin + '/' && w && /\/sw-cliente\.js$/.test(w.scriptURL)) r.unregister();
            });
        }).catch(function () {});
        navigator.serviceWorker.register('/compartir/sw-hub.js', { scope: '/compartir/' })
            .catch(function (e) { console.warn('[sw-hub] registro fallido:', e); });
    });
}
