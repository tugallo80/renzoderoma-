/**
 * Estado de cuenta de un contratista (SOLO LECTURA): todas sus licitaciones en todos los proyectos, lo contratado, lo
 * pagado y el saldo por proyecto, cada pago con su medio, nro de transacción y comprobante, y el PDF de Tesorería →
 * Contratistas (el mismo generador que la app: functions/documentos → contratista / pdf-contratista.js).
 */
const crypto = require("crypto");
const L = require("../licitaciones/api");
const ESP = require("../sociedad/espacio");

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (x) => { const n = typeof x === "string" ? parseFloat(x.replace(",", ".")) : Number(x); return isFinite(n) ? n : 0; };
const filas = (o) => Object.entries(o && typeof o === "object" ? o : {}).filter(([, x]) => x && typeof x === "object");
const sinAcentos = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

/** Rutas que lee (además de las de documentos para el PDF). */
const RUTAS = [/^proyectos$/, /^personal$/, /^personal\/[^/]+\/nombre$/, /^clientes$/];

module.exports = function crear({ falla, acotar }) {
    return [
        {
            def: {
                name: "estado_cuenta_contratista",
                title: "Estado de cuenta de un contratista",
                description: "SOLO LECTURA. Estado de cuenta de un contratista o proveedor de mano de obra en TODOS sus proyectos (como Tesorería → Contratistas): por proyecto, lo contratado (contrato + extras), lo pagado y el saldo; cada pago con fecha, monto, medio, nro de transacción y si tiene comprobante; y el PDF de Tesorería con enlace de descarga. trabajador: nombre (o parte, ej. \"Datecolor\") o worker_id de buscar_trabajador. desde/hasta (AAAA-MM-DD) filtran los pagos; espacio filtra los proyectos (rubik o sociedad). Usá ESTO en vez de juntar licitaciones a mano.",
                inputSchema: { type: "object", properties: {
                    trabajador: { type: "string", maxLength: 80, description: "Nombre (o parte) o worker_id." },
                    desde: { type: "string", description: "AAAA-MM-DD (pagos desde)." }, hasta: { type: "string", description: "AAAA-MM-DD (pagos hasta)." },
                    espacio: { type: "string", enum: ESP.ESPACIOS },
                    sin_pdf: { type: "boolean", description: "true: solo los datos, sin generar el PDF." },
                }, required: ["trabajador"] },
                annotations: { readOnlyHint: true },
            },
            async correr(almacen, uid, e) {
                if (e.desde && !FECHA.test(e.desde)) falla("desde: AAAA-MM-DD");
                if (e.hasta && !FECHA.test(e.hasta)) falla("hasta: AAAA-MM-DD");
                const al = acotar(almacen, RUTAS);
                // quién: por worker_id exacto o por nombre (uno solo)
                const personal = (await al.leer("personal")) || {};
                const t = String(e.trabajador || "").trim();
                let wid = personal[t] && typeof personal[t] === "object" ? t : null;
                if (!wid) {
                    const q = sinAcentos(t);
                    const cand = Object.entries(personal).filter(([k, w]) => w && typeof w === "object" && typeof w.nombre === "string"
                        && sinAcentos([w.nombre, w.empresa, w.propietario].filter(Boolean).join(" ")).includes(q));
                    const exacto = cand.filter(([, w]) => sinAcentos(w.nombre) === q);
                    const uno = exacto.length === 1 ? exacto : cand;
                    if (uno.length !== 1) falla(uno.length ? `Hay ${uno.length} que coinciden con "${t}": ${uno.slice(0, 8).map(([k, w]) => `${w.nombre} (${k})`).join(", ")}. Pasá el worker_id.` : `No hay nadie en Personal que coincida con "${t}".`);
                    wid = uno[0][0];
                }
                const nombre = personal[wid].nombre;
                const [todos, clientes] = await Promise.all([al.leer("proyectos"), al.leer("clientes")]);
                const enRango = (f) => (!e.desde || String(f || "") >= e.desde) && (!e.hasta || String(f || "").slice(0, 10) <= e.hasta);
                const proyectos = [], pagos = [];
                filas(todos).forEach(([cid, ps]) => filas(ps).forEach(([pid, p]) => {
                    if (p.archivado === true || !p.licitaciones) return;
                    const espacio = ESP.espacioDe(p, (clientes || {})[cid]);
                    if (e.espacio && espacio !== e.espacio) return;
                    filas(p.licitaciones).forEach(([lid, l]) => {
                        if (l.is_supervision || l.is_internal_assignment) return;
                        const es = l.worker_id === wid || (!l.worker_id && sinAcentos(l.worker_name) === sinAcentos(nombre));
                        if (!es || l.estado === "anulada") return;
                        const ps2 = filas(l.pagos);
                        const pagadoTotal = r2(ps2.reduce((s, [, x]) => s + num(x.monto), 0));
                        const cuenta = L.APROBADAS.includes(l.estado) || (pagadoTotal > 0 && l.estado !== "rechazado");
                        const contrato = cuenta ? num(l.precio_final || l.precio_propuesto) : 0;
                        const extras = cuenta ? r2(filas(l.extras).reduce((s, [, x]) => s + num(x.monto), 0)) : 0;
                        const enPeriodo = ps2.filter(([, x]) => enRango(x.fecha));
                        enPeriodo.forEach(([k, x]) => pagos.push({ fecha: String(x.fecha || "").slice(0, 10) || null, proyecto: p.nombre || pid, cid, pid, lid, pago: k,
                            monto: r2(x.monto), tipo: x.tipo || "pago", medio: (x.pagado_con && x.pagado_con.medio) || null, nro: x.nro || null,
                            concepto: x.concepto || x.nota || null, comprobante: x.comprobante ? "sí" : "no" }));
                        proyectos.push({ proyecto: p.nombre || pid, cid, pid, lid, espacio, estado: l.estado || null,
                            contratado: r2(contrato + extras), contrato: r2(contrato), extras: extras || undefined, pagado: pagadoTotal,
                            pagado_en_periodo: e.desde || e.hasta ? r2(enPeriodo.reduce((s, [, x]) => s + num(x.monto), 0)) : undefined,
                            saldo: r2(contrato + extras - pagadoTotal), sin_contrato: cuenta ? undefined : `estado ${l.estado || "sin estado"}: no cuenta como contratado` });
                    });
                }));
                if (!proyectos.length) falla(`${nombre} no tiene licitaciones${e.espacio ? ` en el espacio ${e.espacio}` : ""}.`);
                proyectos.sort((a, b) => String(a.proyecto).localeCompare(String(b.proyecto), "es"));
                pagos.sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));
                const tot = (k) => r2(proyectos.reduce((s, x) => s + (Number(x[k]) || 0), 0));
                const salida = { trabajador: nombre, worker_id: wid, propietario: personal[wid].propietario || undefined,
                    totales: { licitaciones: proyectos.length, contratado: tot("contratado"), pagado: tot("pagado"), saldo: tot("saldo"),
                        pagado_en_periodo: e.desde || e.hasta ? r2(pagos.reduce((s, x) => s + x.monto, 0)) : undefined },
                    proyectos, pagos, pagos_sin_comprobante: pagos.filter((x) => x.comprobante === "no").length || undefined,
                    filtros: e.desde || e.hasta || e.espacio ? { desde: e.desde, hasta: e.hasta, espacio: e.espacio } : undefined };
                if (e.sin_pdf === true) return salida;
                // PDF de Tesorería → Contratistas, solo con estos proyectos
                const D = require("../documentos");
                try {
                    const vistos = new Set(); const lista = [];
                    proyectos.forEach((x) => { const k = `${x.cid}/${x.pid}`; if (!vistos.has(k)) { vistos.add(k); lista.push({ cid: x.cid, pid: x.pid }); } });
                    const r = await D.TIPOS.contratista(acotar(almacen, D.RUTAS), { worker_id: wid, proyectos: lista });
                    const buf = Buffer.from(r.doc.output("arraybuffer"));
                    const seguro = String(r.nombre).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 100) + ".pdf";
                    const ruta = `documentos/contratistas/${wid.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60)}/${seguro}`;
                    const url = await almacen.subirArchivo(ruta, buf, "application/pdf", { token: crypto.randomUUID() });
                    salida.pdf = { nombre: r.nombre, url, paginas: r.doc.getNumberOfPages(), bytes: buf.length };
                } catch (err) {
                    console.warn("[rubikMcp] estado_cuenta_contratista (PDF)", String(err && err.stack || err).slice(0, 400));
                    salida.pdf = { error: `no se pudo armar el PDF: ${String(err && err.message || err).slice(0, 200)}` };
                }
                return salida;
            },
        },
    ];
};

module.exports.RUTAS = RUTAS;
