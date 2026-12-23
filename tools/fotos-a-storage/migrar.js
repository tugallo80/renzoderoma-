#!/usr/bin/env node
// Pasa las fotos guardadas como base64 dentro de /proyectos a Firebase Storage y deja en la base la URL de descarga
// en el mismo campo. Lo corre el dueño en Cloud Shell (la cuenta de Claude no puede leer la base).
//
//   node migrar.js --dry-run                 → solo cuenta: cuántas fotos y cuántos MB hay. No cambia nada.
//   node migrar.js --aplicar                 → sube y reemplaza. Pide escribir SI. Deja un registro .jsonl.
//   node migrar.js --revertir <registro>     → vuelve a poner el base64 desde Storage (por si algo se rompió).
// Opciones: --cliente <cid> (solo ese cliente), --proyecto <cid>/<pid> (solo ese proyecto).
//
// Seguridad:
//  - Cada reemplazo es una transacción sobre esa sola hoja: si la app la cambió mientras tanto, no se toca.
//  - La foto queda en Storage con el mismo nombre que usa la app (hash del contenido): repetirlo no duplica nada.
//  - El registro guarda ruta + URL (no las fotos): con --revertir se deshace.
//  - Nunca imprime datos de clientes, solo rutas y tamaños.
"use strict";
const fs = require("fs");
const readline = require("readline");
const crypto = require("crypto");
const admin = require("firebase-admin");
const N = require("./nucleo");

const PROYECTO = "rubik-bolivia";
const DB_URL = "https://rubik-bolivia-default-rtdb.firebaseio.com";
const BUCKET = "rubik-bolivia.firebasestorage.app";
const PARALELO = 4;

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const MODO = args.includes("--aplicar") ? "aplicar" : args.includes("--dry-run") ? "dry-run" : args.includes("--revertir") ? "revertir" : null;
if (!MODO) {
    console.log("Uso: node migrar.js --dry-run | --aplicar | --revertir <registro.jsonl>  [--cliente <cid>] [--proyecto <cid>/<pid>]");
    process.exit(2);
}

// Credencial: la de tu sesión de Cloud Shell (gcloud auth print-access-token), igual que tools/cobros-informe.sh.
// Con RUBIK_CREDENCIAL=adc usa las Application Default Credentials.
const { execSync } = require("child_process");
let tokenCache = null;
const credencial = process.env.RUBIK_CREDENCIAL === "adc" ? admin.credential.applicationDefault() : {
    async getAccessToken() {
        if (!tokenCache || tokenCache.vence < Date.now()) {
            const t = execSync("gcloud auth print-access-token", { encoding: "utf8" }).trim();
            tokenCache = { access_token: t, vence: Date.now() + 40 * 60 * 1000 };
        }
        return { access_token: tokenCache.access_token, expires_in: 2400 };
    },
};
admin.initializeApp({ credential: credencial, databaseURL: DB_URL, storageBucket: BUCKET, projectId: PROYECTO });
const db = admin.database();
const bucket = admin.storage().bucket();

/** Claves hijas sin bajar el contenido (REST ?shallow=true). */
async function claves(ruta) {
    const { access_token } = await credencial.getAccessToken();
    const r = await fetch(`${DB_URL}/${ruta.split("/").map(encodeURIComponent).join("/")}.json?shallow=true`, { headers: { Authorization: `Bearer ${access_token}` } });
    if (r.status === 401 || r.status === 403) throw new Error(`Sin permiso para leer la base (HTTP ${r.status}). Corré esto en Cloud Shell con la cuenta dueña de rubik-bolivia.`);
    if (!r.ok) throw new Error(`No pude listar ${ruta}: HTTP ${r.status}`);
    const v = await r.json();
    return v && typeof v === "object" ? Object.keys(v) : [];
}

async function listaProyectos() {
    const p = opt("--proyecto");
    if (p) { const [cid, pid] = p.split("/"); return [{ cid, pid }]; }
    const cids = opt("--cliente") ? [opt("--cliente")] : await claves("proyectos");
    const out = [];
    for (const cid of cids) for (const pid of await claves(`proyectos/${cid}`)) out.push({ cid, pid });
    return out;
}

/** Corre fn con un listener activo en ref: así las transacciones arrancan con el valor real y no con null. */
async function conCache(ref, fn) {
    let primero;
    const listo = new Promise((ok, mal) => { primero = ok; ref.on("value", (s) => primero(s), mal); });
    try { return await fn(await listo); } finally { ref.off("value"); }
}

async function enParalelo(lista, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: n }, async () => { while (i < lista.length) { const x = lista[i++]; await fn(x); } }));
}

/** Sube (si no está) y devuelve la URL de descarga. */
const subidas = new Map();
function subir(rutaDb, dataUrl) {
    const d = N.decodificar(dataUrl);
    const ruta = `${N.carpetaDe(rutaDb)}/${d.hash}.${d.ext}`;
    if (subidas.has(ruta)) return subidas.get(ruta);
    const p = (async () => {
        const f = bucket.file(ruta);
        const [existe] = await f.exists();
        let token;
        if (existe) {
            const [meta] = await f.getMetadata();
            token = ((meta.metadata || {}).firebaseStorageDownloadTokens || "").split(",")[0];
            if (!token) { token = crypto.randomUUID(); await f.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } }); }
        } else {
            token = crypto.randomUUID();
            await f.save(d.bytes, { resumable: false, contentType: d.mime,
                metadata: { cacheControl: "public, max-age=31536000", metadata: { firebaseStorageDownloadTokens: token, origen: "migracion-base64" } } });
        }
        return { url: N.urlDescarga(BUCKET, ruta, token), bytes: d.bytes.length };
    })();
    subidas.set(ruta, p);
    return p;
}

function preguntar(t) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((ok) => rl.question(t, (r) => { rl.close(); ok(r.trim()); }));
}

async function contarYMigrar(aplicar) {
    const proyectos = await listaProyectos();
    console.log(`Proyectos a revisar: ${proyectos.length}`);
    const tot = { fotos: 0, base64: 0, proyConFotos: 0, hechas: 0, saltadas: 0, errores: 0 };
    const porNodo = {};
    const top = [];
    const registro = aplicar ? `registro-fotos-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl` : null;
    let hechos = 0;

    await enParalelo(proyectos, aplicar ? 2 : PARALELO, async ({ cid, pid }) => {
        const base = `proyectos/${cid}/${pid}`;
        await conCache(db.ref(base), async (snap) => {
        const fotos = N.buscarFotos(snap.val());
        hechos++;
        if (hechos % 25 === 0) console.log(`  … ${hechos}/${proyectos.length}`);
        if (!fotos.length) return;
        tot.proyConFotos++;
        let tamProy = 0;
        for (const f of fotos) {
            tot.fotos++; tot.base64 += f.valor.length; tamProy += f.valor.length;
            const nodo = f.ruta.split("/")[0];
            porNodo[nodo] = porNodo[nodo] || { fotos: 0, base64: 0 };
            porNodo[nodo].fotos++; porNodo[nodo].base64 += f.valor.length;
        }
        top.push({ ruta: base, fotos: fotos.length, base64: tamProy });
        if (!aplicar) return;

        for (const f of fotos) {
            const rutaDb = `${base}/${f.ruta}`;
            try {
                const { url } = await subir(rutaDb, f.valor);
                // Hay un listener en el proyecto: "actual" es el valor real. Si cambió o se borró → no tocar.
                const r = await db.ref(rutaDb).transaction((actual) => (actual === f.valor ? url : undefined));
                if (r.committed && r.snapshot.val() === url) {
                    tot.hechas++;
                    fs.appendFileSync(registro, JSON.stringify({ ruta: rutaDb, url, base64: f.valor.length }) + "\n");
                } else tot.saltadas++;
            } catch (e) { tot.errores++; console.warn(`  ⚠️ ${rutaDb}: ${e.message}`); }
        }
        });
    });

    console.log("\n================ RESUMEN ================");
    console.log(`Proyectos revisados:       ${proyectos.length}`);
    console.log(`Proyectos con fotos base64: ${tot.proyConFotos}`);
    console.log(`Fotos base64:               ${tot.fotos}`);
    console.log(`Tamaño en la base:          ${N.mb(tot.base64)}`);
    console.log("\nPor sección del proyecto:");
    Object.entries(porNodo).sort((a, b) => b[1].base64 - a[1].base64)
        .forEach(([k, v]) => console.log(`  ${k.padEnd(28)} ${String(v.fotos).padStart(5)} fotos  ${N.mb(v.base64).padStart(10)}`));
    console.log("\nProyectos más pesados:");
    top.sort((a, b) => b.base64 - a.base64).slice(0, 10)
        .forEach((t) => console.log(`  ${t.ruta.padEnd(50)} ${String(t.fotos).padStart(5)} fotos  ${N.mb(t.base64).padStart(10)}`));
    if (aplicar) {
        console.log(`\nReemplazadas: ${tot.hechas}   Sin tocar (cambiaron mientras tanto): ${tot.saltadas}   Errores: ${tot.errores}`);
        console.log(`Registro: ${registro}   (para deshacer: node migrar.js --revertir ${registro})`);
    } else {
        console.log("\nNo se cambió nada (--dry-run). Para migrar: node migrar.js --aplicar");
    }
}

async function revertir() {
    const archivo = opt("--revertir");
    if (!archivo || !fs.existsSync(archivo)) { console.error("Falta el registro: node migrar.js --revertir <registro.jsonl>"); process.exit(2); }
    const filas = fs.readFileSync(archivo, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    console.log(`Fotos a devolver a la base: ${filas.length}`);
    if ((await preguntar("¿Vuelvo a poner el base64 en la base? Escribí SI: ")) !== "SI") { console.log("No se cambió nada."); return; }
    let ok = 0, saltadas = 0;
    await enParalelo(filas, PARALELO, async ({ ruta, url }) => {
        const rutaSt = decodeURIComponent(new URL(url).pathname.split("/o/")[1]);
        const f = bucket.file(rutaSt);
        const [[bytes], [meta]] = await Promise.all([f.download(), f.getMetadata()]);
        const dataUrl = `data:${meta.contentType || "image/jpeg"};base64,${bytes.toString("base64")}`;
        const r = await conCache(db.ref(ruta), () => db.ref(ruta).transaction((actual) => (actual === url ? dataUrl : undefined)));
        if (r.committed && r.snapshot.val() === dataUrl) ok++; else saltadas++;
    });
    console.log(`Devueltas: ${ok}   Sin tocar (ya no tenían esa URL): ${saltadas}`);
}

(async () => {
    console.log(`Proyecto ${PROYECTO} — modo: ${MODO}`);
    if (MODO === "revertir") return revertir();
    if (MODO === "aplicar") {
        console.log("Esto sube las fotos base64 de /proyectos a Storage y en la base deja la URL en su lugar.");
        if ((await preguntar("¿Seguimos? Escribí SI: ")) !== "SI") { console.log("No se cambió nada."); return; }
    }
    await contarYMigrar(MODO === "aplicar");
})().then(() => process.exit(0), (e) => { console.error("❌", e.message); process.exit(1); });
