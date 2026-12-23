// Solo para probar.js: reemplaza firebase-admin y fetch por versiones en memoria (estado en FALSO_ESTADO).
"use strict";
const Module = require("module");
const fs = require("fs");
const ARCH = process.env.FALSO_ESTADO;
const estado = JSON.parse(fs.readFileSync(ARCH, "utf8"));   // {db, storage:{ruta:{b64,meta}}}
const guardar = () => fs.writeFileSync(ARCH, JSON.stringify(estado));
const get = (ruta) => ruta.split("/").filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), estado.db) ?? null;
function put(ruta, v) { const p = ruta.split("/").filter(Boolean); let o = estado.db; p.slice(0, -1).forEach((k) => { o[k] = o[k] || {}; o = o[k]; }); o[p.at(-1)] = v; guardar(); }
const snap = (v) => ({ val: () => v });
const cambiarDuranteListener = process.env.FALSO_CAMBIAR;   // ruta que "la app" cambia mientras migramos
const admin = {
    initializeApp: () => {}, credential: { applicationDefault: () => ({ getAccessToken: async () => ({ access_token: "t" }) }) },
    app: () => ({ options: { credential: { getAccessToken: async () => ({ access_token: "t" }) } } }),
    database: () => ({ ref: (ruta) => ({
        on: (_e, cb) => { setTimeout(() => { cb(snap(structuredClone(get(ruta)))); if (cambiarDuranteListener) { put(cambiarDuranteListener, "cambiado-por-la-app"); } }, 0); },
        off: () => {},
        transaction: async (fn) => { const r = fn(get(ruta)); if (r === undefined) return { committed: false, snapshot: snap(get(ruta)) }; put(ruta, r); return { committed: true, snapshot: snap(r) }; },
    }) }),
    storage: () => ({ bucket: () => ({ file: (ruta) => ({
        exists: async () => [!!estado.storage[ruta]],
        getMetadata: async () => [estado.storage[ruta].meta],
        setMetadata: async (m) => { Object.assign(estado.storage[ruta].meta, m); guardar(); },
        save: async (bytes, o) => { estado.storage[ruta] = { b64: bytes.toString("base64"), meta: { contentType: o.contentType, metadata: o.metadata.metadata } }; guardar(); },
        download: async () => [Buffer.from(estado.storage[ruta].b64, "base64")],
    }) }) }),
};
global.fetch = async (url) => {
    const ruta = new URL(url).pathname.replace(/^\//, "").replace(/\.json$/, "");
    const v = get(ruta);
    const s = v && typeof v === "object" ? Object.fromEntries(Object.keys(v).map((k) => [k, true])) : v;
    return { ok: true, json: async () => s };
};
const cargar = Module._load;
Module._load = function (pedido, ...r) { return pedido === "firebase-admin" ? admin : cargar.call(this, pedido, ...r); };
