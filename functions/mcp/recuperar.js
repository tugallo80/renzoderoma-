/**
 * Recuperar comprobantes por el conector (functions/recuperar/api.js): ver lo que quedó de un chat de WhatsApp subido en la
 * app (Recuperar comprobantes), pegar los seguros y decidir el resto. La decisión la toma Claude (sin IA paga del servidor)
 * y se hace con las mismas operaciones de compras, licitaciones y rendiciones: no pisa fotos ni duplica (idempotente por foto).
 */
const Rec = require("../recuperar/api");
const C = require("../compras/api");
const L = require("../licitaciones/api");
const R = require("../rendiciones/api");

const GRUPOS = ["pendientes", "seguros", "dudas", "sin_registro", "aplicados", "todos"];
const MAX_POR_LLAMADA = 25;

const esSegura = (a) => a.estado === "leido" && a.candidatos[0] && a.candidatos[0].confianza === "segura";
const enGrupo = {
    seguros: esSegura,
    dudas: (a) => a.estado === "leido" && a.candidatos[0] && !esSegura(a),
    sin_registro: (a) => a.estado === "leido" && a.lectura && a.lectura.es_comprobante && !a.candidatos.length,
    aplicados: (a) => a.estado === "aplicado",
    todos: () => true,
};
enGrupo.pendientes = (a) => enGrupo.dudas(a) || enGrupo.sin_registro(a);

function compacto(a) {
    const l = a.lectura || {};
    return {
        sha: a.sha, archivo: a.origen.nombre || null, enviado: [a.origen.fecha, a.origen.hora].filter(Boolean).join(" ") || null, texto_chat: a.origen.texto || null,
        leido: { tipo: l.tipo, monto: l.monto, fecha: l.fecha, nro_transaccion: l.nro_transaccion, nro_factura: l.nro_factura, nit: l.nit,
            quien: l.beneficiario || l.emisor || null, detalle: l.detalle },
        candidatos: a.candidatos.map((c) => ({ destino: c.destino, confianza: c.confianza, coincide_en: c.motivos, monto: c.monto, fecha: c.fecha, quien: c.quien,
            proyecto: c.proyecto, detalle: c.detalle, ya_tiene_foto: c.tiene_foto })),
        propuesta: a.propuesta || undefined, aplicado: a.aplicado || undefined,
    };
}

module.exports = function crear({ falla, acotar }) {
    return [{
        def: {
            name: "recuperar_comprobantes",
            title: "Recuperar comprobantes del WhatsApp",
            description: "Las fotos de comprobantes de un chat de WhatsApp que el dueño subió en la app (pantalla Recuperar comprobantes), ya leídas y cruzadas "
                + "con compras, pagos de mano de obra y rendiciones. accion: "
                + "\"ver\" (sin lote: los lotes; con lote: resumen y los archivos de un grupo — pendientes = con dudas + no cargados —, con contexto: true trae proyectos y licitaciones para decidir); "
                + "\"aplicar_seguros\" (SOLO pega fotos de coincidencia segura en movimientos que ya existen y no tienen foto; nunca registra compras ni pagos; de a 25, repetir hasta quedan: 0); "
                + "Lotes: los chats subidos en la app y \"bandeja_whatsapp\" (lo que el dueño le manda a Kay, se guarda solo). \"decidir\" (decisiones: [{sha, accion: pegar {destino de un candidato} | ya_estaba {destino} | registrar_compra {cid, pid | categoria, proveedor, nota} | "
                + "registrar_pago {cid, pid, lid, concepto} | descartar}], hasta 25). Escribe en la app: solo con el sí del dueño. Ante la duda, no decidas: "
                + "dejalo para el dueño. No pisa fotos que ya estén ni duplica compras o pagos.",
            inputSchema: { type: "object", properties: {
                accion: { type: "string", enum: ["ver", "aplicar_seguros", "decidir"] },
                lote: { type: "string" },
                grupo: { type: "string", enum: GRUPOS, description: "Para ver (por defecto pendientes)." },
                desde: { type: "integer", minimum: 0, description: "Para ver: paginado." },
                contexto: { type: "boolean", description: "Para ver: proyectos y licitaciones vigentes." },
                decisiones: { type: "array", maxItems: MAX_POR_LLAMADA, items: { type: "object", properties: {
                    sha: { type: "string" }, accion: { type: "string", enum: ["pegar", "ya_estaba", "registrar_compra", "registrar_pago", "descartar"] },
                    destino: { type: "object" }, cid: { type: "string" }, pid: { type: "string" }, lid: { type: "string" }, categoria: { type: "string" },
                    proveedor: { type: "string" }, nota: { type: "string" }, concepto: { type: "string" }, por_que: { type: "string" },
                }, required: ["sha", "accion"] } },
            }, required: ["accion"] },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        },
        async correr(almacen, uid, e) {
            const quien = { uid, rol: "dueño", nombre: null, via: "claude" };
            const alm = acotar(almacen, Rec.RUTAS);
            const deps = {
                leer: async () => { throw new Error("La lectura de fotos se hace desde la app."); },
                proponer: async () => ({ accion: "nada" }),
                modulos: {
                    compras: (b) => C.atender(acotar(almacen, C.RUTAS), b, quien),
                    licitaciones: (b) => L.atender(acotar(almacen, L.RUTAS), b, quien),
                    rendiciones: (b) => R.atender(acotar(almacen, R.RUTAS), b, quien),
                },
            };
            const api = async (b) => {
                const r = await Rec.atender(alm, b, quien, deps);
                if (r.status !== 200) { const err = new Error((r.cuerpo && r.cuerpo.error) || `no se pudo (${r.status})`); err.status = r.status; throw err; }
                return r.cuerpo;
            };
            if (e.accion === "ver") {
                if (!e.lote) return api({ accion: "lotes" });
                const v = await api({ accion: "ver", lote: e.lote });
                const grupo = GRUPOS.includes(e.grupo) ? e.grupo : "pendientes";
                const lista = v.archivos.filter(enGrupo[grupo]);
                const desde = Math.max(0, Number(e.desde) || 0);
                const out = { lote: v.lote, nombre: v.info.nombre, resumen: v.resumen, grupo, total_grupo: lista.length, desde,
                    archivos: lista.slice(desde, desde + 30).map(compacto) };
                if (desde + 30 < lista.length) out.siguiente = desde + 30;
                if (e.contexto) Object.assign(out, await Rec.contexto(alm));
                return out;
            }
            if (e.accion === "aplicar_seguros") {
                if (!e.lote) falla("Falta el lote.");
                const v = await api({ accion: "ver", lote: e.lote });
                const tareas = [];
                v.archivos.forEach((a) => {
                    // solo pegar (23/12): registrar una compra o un pago nuevo es una decisión del dueño, una por una (decidir)
                    if (esSegura(a) && !a.candidatos[0].tiene_foto) tareas.push({ a, b: { accion: "aplicar", lote: e.lote, sha: a.sha, destino: a.candidatos[0].destino } });
                });
                const hechos = [], errores = [];
                for (const t of tareas.slice(0, MAX_POR_LLAMADA)) {
                    try { const r = await api(t.b); hechos.push({ sha: t.a.sha, monto: t.a.lectura && t.a.lectura.monto, destino: r.destino, ya_estaba: r.ya_estaba || undefined, registrado: r.registrado || undefined }); }
                    catch (err) { errores.push({ sha: t.a.sha, archivo: t.a.origen.nombre, monto: t.a.lectura && t.a.lectura.monto, error: err.message }); }
                }
                return { ok: true, hechos: hechos.length, errores, quedan: Math.max(0, tareas.length - MAX_POR_LLAMADA), detalle: hechos };
            }
            if (e.accion === "decidir") {
                if (!e.lote) falla("Falta el lote.");
                const ds = Array.isArray(e.decisiones) ? e.decisiones.slice(0, MAX_POR_LLAMADA) : falla("Faltan las decisiones.");
                const res = [];
                for (const d of ds) {
                    try { res.push(Object.assign({ sha: d.sha }, await api({ accion: "decidir", lote: e.lote, sha: d.sha, decision: d }))); }
                    catch (err) { res.push({ sha: d.sha, ok: false, error: err.message }); }
                }
                return { ok: true, resultados: res };
            }
            falla("accion: ver, aplicar_seguros o decidir.");
        },
    }];
};
