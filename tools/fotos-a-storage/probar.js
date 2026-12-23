// Pruebas sin red: núcleo de la migración + public/js/fotos-storage.js con un Firebase falso. Uso: node probar.js
"use strict";
const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { webcrypto } = require("crypto");
const N = require("./nucleo");

const foto = (relleno = "A", mime = "image/jpeg") => `data:${mime};base64,` + Buffer.alloc(6000, relleno).toString("base64");
const F1 = foto("A"), F2 = foto("B", "image/png");

// ── núcleo ──
assert.equal(N.esFoto(F1), true);
assert.equal(N.esFoto("data:image/png;base64,AAAA"), false, "las chicas quedan");
assert.equal(N.esFoto("https://x"), false);
const hallados = N.buscarFotos({ nombre: "x", presupuesto: { items: [{ fotos: [F1, { data: F2, name: "a.png" }] }] } });
assert.deepEqual(hallados.map((h) => h.ruta), ["presupuesto/items/0/fotos/0", "presupuesto/items/0/fotos/1/data"]);
assert.equal(N.carpetaDe("proyectos/c1/p1/presupuesto/items/0/fotos/0"), "proyectos/c1/p1/img");
assert.equal(N.carpetaDe("proyectos/c1/logo"), "proyectos/c1/_cliente/img");
const d = N.decodificar(F1);
assert.equal(d.ext, "jpg"); assert.equal(d.hash.length, 32);

// ── helper del navegador con Firebase falso ──
async function probarNavegador() {
    const escrito = [];             // [{op, ruta, valor}]
    const subido = new Map();       // ruta storage → bytes
    let fallarSubida = false;
    class Reference {
        constructor(ruta) { this.ruta = ruta; this.key = ruta.split("/").pop(); }
        toString() { return "https://db.example.com/" + this.ruta.split("/").map(encodeURIComponent).join("/"); }
        child(k) { return new Reference(this.ruta + "/" + k); }
        set(v) { escrito.push({ op: "set", ruta: this.ruta, valor: v }); return Promise.resolve(); }
        update(v) { escrito.push({ op: "update", ruta: this.ruta, valor: v }); return Promise.resolve(); }
        push(v) { const r = this.child("k" + escrito.length); const p = v === undefined ? Promise.resolve(r) : r.set(v).then(() => r); r.then = p.then.bind(p); r.catch = p.catch.bind(p); return r; }
    }
    const storage = { setMaxUploadRetryTime() {}, ref: (ruta) => ({
        getDownloadURL: async () => { if (!subido.has(ruta)) throw new Error("404"); return "https://st/" + ruta; },
        put: async (bytes) => { if (fallarSubida) throw new Error("sin red"); await new Promise((r) => setTimeout(r, 20)); subido.set(ruta, bytes); },
    }) };
    const window = { addEventListener() {}, firebase: { database: { Reference }, storage: () => storage } };
    const ctx = { window, crypto: webcrypto, atob: (s) => Buffer.from(s, "base64").toString("binary"), console, setTimeout, Promise, Map, Uint8Array, document: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../public/js/fotos-storage.js"), "utf8"), ctx);
    await new Promise((r) => setTimeout(r, 50));
    const R = (r) => new Reference(r);

    // sin fotos: escribe directo (síncrono, igual que antes)
    R("proyectos/c/p/nombre").set("Stand");
    assert.equal(escrito.at(-1).valor, "Stand");

    // con foto: sube y guarda la URL en el mismo campo; el objeto del que llama no cambia
    const items = [{ desc: "Mueble", fotos: [F1, { data: F2, name: "b.png" }] }];
    const p1 = R("proyectos/c/p/presupuesto/items").set(items);
    R("proyectos/c/p/presupuesto/total").set(10);   // sin fotos, pero tiene que esperar su turno
    await p1; await new Promise((r) => setTimeout(r, 10));
    const iSet = escrito.findIndex((e) => e.ruta === "proyectos/c/p/presupuesto/items");
    const iTot = escrito.findIndex((e) => e.ruta === "proyectos/c/p/presupuesto/total");
    assert.ok(iSet >= 0 && iSet < iTot, "las escrituras llegan en orden");
    const guardado = escrito[iSet].valor;
    const rutaF1 = `proyectos/c/p/img/${N.decodificar(F1).hash}.jpg`;
    assert.equal(guardado[0].fotos[0], "https://st/" + rutaF1, "mismo nombre que la migración");
    assert.match(guardado[0].fotos[1].data, /^https:\/\/st\/proyectos\/c\/p\/img\/[0-9a-f]{32}\.png$/);
    assert.equal(guardado[0].fotos[1].name, "b.png");
    assert.ok(items[0].fotos[0] === F1, "no toca el objeto original");
    assert.equal(subido.size, 2);

    // la misma foto otra vez (autoguardado): no se vuelve a subir
    await R("proyectos/c/p/presupuesto/items/0/fotos/0").set(F1);
    assert.equal(subido.size, 2);
    assert.equal(escrito.at(-1).valor, "https://st/" + rutaF1);

    // update multi-ruta desde la raíz
    const F3 = foto("C");
    await R("").update({ "proyectos/c2/p2/cad/foto": F3, "otro/nodo": F3 });
    const u = escrito.at(-1).valor;
    assert.match(u["proyectos/c2/p2/cad/foto"], /^https:\/\/st\/proyectos\/c2\/p2\/img\//);
    assert.ok(u["otro/nodo"] === F3, "fuera de /proyectos no se toca");

    // push: devuelve la clave al toque y la promesa termina con la referencia
    const F4 = foto("D");
    const hijo = R("proyectos/c/p/fotos_obra").push({ img: F4 });
    assert.ok(hijo.key);
    const refFinal = await hijo;
    assert.equal(refFinal.key, hijo.key);
    assert.match(escrito.at(-1).valor.img, /^https:\/\/st\//);

    // si Storage falla, se guarda el base64 como antes
    fallarSubida = true;
    const F5 = foto("E");
    await R("proyectos/c/p/x").set(F5);
    assert.ok(escrito.at(-1).valor === F5, "falla → base64");
    assert.equal(window.RubikFotos.pendientes(), 0);
}



// ── migrar.js con firebase-admin falso (falso-admin.js) ──
const { spawnSync } = require("child_process");
const os = require("os");
function correr(args, entrada, extra = {}) {   // corre en la carpeta temporal: el registro queda ahí
    const r = spawnSync(process.execPath, ["-r", path.join(__dirname, "falso-admin.js"), path.join(__dirname, "migrar.js"), ...args],
        { cwd: path.dirname(extra.FALSO_ESTADO), input: entrada, encoding: "utf8", env: { ...process.env, RUBIK_CREDENCIAL: "adc", ...extra } });
    if (r.status !== 0) throw new Error(r.stdout + r.stderr);
    return r.stdout;
}
function probarMigracion() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fotos-"));
    const ARCH = path.join(dir, "estado.json");
    const G1 = foto("G"), G2 = foto("H", "image/png");
    fs.writeFileSync(ARCH, JSON.stringify({ storage: {}, db: { proyectos: {
        c1: { p1: { nombre: "Stand", presupuesto: { items: [{ fotos: [G1, { data: G2, name: "x.png" }] }] }, chica: "data:image/png;base64,AA" } },
        c2: { p2: { nombre: "Sin fotos" }, p3: { cad: { foto: G1 } } } } } }));
    const env = { FALSO_ESTADO: ARCH };
    const leer = () => JSON.parse(fs.readFileSync(ARCH, "utf8"));

    const seco = correr(["--dry-run"], "", env);
    assert.match(seco, /Fotos base64:\s+3/);
    assert.match(seco, /Proyectos con fotos base64: 2/);
    assert.equal(Object.keys(leer().storage).length, 0, "dry-run no sube");
    assert.ok(leer().db.proyectos.c1.p1.presupuesto.items[0].fotos[0] === G1, "dry-run no cambia");

    // aplicar, con la app cambiando una de las hojas mientras tanto
    const ap = correr(["--aplicar"], "SI\n", { ...env, FALSO_CAMBIAR: "proyectos/c1/p1/presupuesto/items/0/fotos/1/data" });
    assert.match(ap, /Reemplazadas: 2\s+Sin tocar \(cambiaron mientras tanto\): 1\s+Errores: 0/);
    const db = leer().db.proyectos;
    assert.match(db.c1.p1.presupuesto.items[0].fotos[0], /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/rubik-bolivia\.firebasestorage\.app\/o\/proyectos%2Fc1%2Fp1%2Fimg%2F[0-9a-f]{32}\.jpg\?alt=media&token=/);
    assert.equal(db.c1.p1.presupuesto.items[0].fotos[1].data, "cambiado-por-la-app", "no pisa lo que cambió la app");
    assert.equal(db.c1.p1.chica, "data:image/png;base64,AA");
    assert.match(db.c2.p3.cad.foto, /proyectos%2Fc2%2Fp3%2Fimg/);
    const st = leer().storage;
    const rutaG1 = `proyectos/c1/p1/img/${N.decodificar(G1).hash}.jpg`;
    assert.ok(st[rutaG1], "mismo nombre que el navegador");
    assert.equal(Buffer.from(st[rutaG1].b64, "base64").equals(N.decodificar(G1).bytes), true);

    // revertir con el registro
    const registro = fs.readdirSync(dir).find((f) => f.startsWith("registro-fotos-"));
    assert.ok(registro);
    const rv = correr(["--revertir", registro], "SI\n", env);
    assert.match(rv, /Devueltas: 2/);
    const db2 = leer().db.proyectos;
    fs.rmSync(dir, { recursive: true, force: true });
    assert.ok(db2.c1.p1.presupuesto.items[0].fotos[0] === G1, "vuelve el base64 original");
    assert.ok(db2.c2.p3.cad.foto === G1);
}

probarNavegador().then(probarMigracion).then(() => console.log("✅ Migración: todas las pruebas pasaron"), (e) => { console.error("❌", String(e).slice(0, 3000)); process.exit(1); });
