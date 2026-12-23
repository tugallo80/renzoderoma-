// Lógica de la migración de fotos base64 → Storage, sin red (se prueba con probar.js).
// Mismas reglas que public/js/fotos-storage.js: mismo tamaño mínimo, mismos tipos y mismo nombre de archivo.
"use strict";
const crypto = require("crypto");

const MIN_LARGO = 4096;
const RE_IMG = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,/i;
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

const esFoto = (v) => typeof v === "string" && v.length >= MIN_LARGO && RE_IMG.test(v.slice(0, 40));

/** Hojas con fotos dentro de un valor: [{ruta: 'a/b/0/c', valor: dataUrl}]. */
function buscarFotos(valor, ruta = "", out = [], prof = 0) {
    if (esFoto(valor)) { out.push({ ruta, valor }); return out; }
    if (prof > 40 || !valor || typeof valor !== "object") return out;
    for (const k of Object.keys(valor)) buscarFotos(valor[k], ruta ? `${ruta}/${k}` : k, out, prof + 1);
    return out;
}

/** data URL → {mime, ext, bytes, hash} (hash = 32 primeros hex del SHA-256 de los bytes, igual que el navegador). */
function decodificar(dataUrl) {
    const mime = RE_IMG.exec(dataUrl.slice(0, 40))[1].toLowerCase().replace("image/jpg", "image/jpeg");
    const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32);
    return { mime, ext: EXT[mime], bytes, hash };
}

/** Ruta en la base (desde la raíz) → carpeta de Storage. proyectos/{cid}/{pid}/... → proyectos/{cid}/{pid}/img */
function carpetaDe(rutaDb) {
    const p = rutaDb.split("/");
    const cid = p[1] || "_sin_cliente";
    const pid = p.length > 3 ? p[2] : "_cliente";
    return `proyectos/${cid}/${pid}/img`;
}

function urlDescarga(bucket, ruta, token) {
    return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(ruta)}?alt=media&token=${token}`;
}

const mb = (n) => (n / 1048576).toFixed(1) + " MB";

module.exports = { MIN_LARGO, esFoto, buscarFotos, decodificar, carpetaDe, urlDescarga, mb };
