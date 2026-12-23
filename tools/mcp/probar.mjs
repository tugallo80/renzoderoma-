// Pruebas del conector MCP "Rubik": login OAuth, herramientas y el flujo propuesta → confirmación.
// Firebase está SIMULADO (almacén en memoria, ID tokens falsos): no toca la base real ni gasta plata.
// Todos los datos son inventados (el repo es público).
// Uso: cd functions && npm install; cd ../tools/mcp && npm test
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { crearEntorno, tokenPara, PKCE } from './entorno.mjs';
const require = createRequire(import.meta.url);
const OA = require('../../functions/mcp/oauth.js');
const H = require('../../functions/mcp/herramientas.js');
const { acotar } = require('../../functions/agente/almacen.js');
const AG = require('../../functions/agente/herramientas.js');
const V0 = (x) => (Array.isArray(x) ? x : Object.keys(x || {}).reduce((l, k) => { l[Number(k)] = x[k]; return l; }, [])).map((y) => (y === undefined ? null : y));

/** Una cotización vieja hecha en el chat de la app (conversación "principal") y aplicada al presupuesto. */
async function cotizacionViejaDeLaApp(ent) {
    const raiz = 'proyectos/cliDemo/proyDemo/agente';
    await ent.almacen.escribir(`${raiz}/conversacion/mensajes/-Kapp1`, { rol: 'dueno', texto: 'Stand con mostrador de melamina 18 mm, 2 planchas, con masillado y pintura', fecha: ent.almacen.ahora() });
    const ctx = { almacen: acotar(ent.almacen, H.RUTAS.agente('cliDemo', 'proyDemo')), cid: 'cliDemo', pid: 'proyDemo', uid: 'renzo', mensajesAgente: [] };
    const armar = AG.HERRAMIENTAS.find((h) => h.def.name === 'armar_borrador');
    const r = await armar.correr(ctx, { operaciones: [
        { op: 'capitulo', nombre: 'Stand' },
        { op: 'item', capitulo: 'Stand', desc: 'Mostrador', und: 'pza', caracteristicas: [{ texto: 'Mostrador con acabado pintado' }] },
        { op: 'fila', item: 'Mostrador', tipo: 'mat', d: 'Melamina 18', clave: 'MDF_18', q: 2, origen_q: 'dueño:-Kapp1' },
        { op: 'fila', item: 'Mostrador', tipo: 'mo', d: 'Masillado y pintura', clave: 'CARPINTERIA', q: 2, origen_q: 'dueño:-Kapp1' },
    ] });
    assert.equal(r.rechazadas.length, 0, JSON.stringify(r.rechazadas));
    const conf = await ok(ent, 'registrar_mensaje_del_dueno', { cid: 'cliDemo', pid: 'proyDemo', conv: 'principal', texto: 'aplicalo' });
    const ap = await ok(ent, 'aplicar_al_presupuesto', { cid: 'cliDemo', pid: 'proyDemo', conv: 'principal', confirmacion: conf.origen });
    assert.equal(ap.agregados, 1);
    const items = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items;
    return { n: items.findIndex((x) => x.desc === 'Mostrador'), item: items.find((x) => x.desc === 'Mostrador') };
}

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);
const llamar = async (ent, nombre, entrada, uid = 'renzo') => {
    const r = await H.llamar(ent.almacen, uid, nombre, entrada);
    const t = r.content[0].text;
    return { error: !!r.isError, texto: t, json: (() => { try { return JSON.parse(t); } catch (e) { return null; } })() };
};
const r2 = (x) => Math.round(x * 100) / 100;
const ok = async (ent, nombre, entrada) => { const r = await llamar(ent, nombre, entrada); assert.ok(!r.error, `${nombre}: ${r.texto}`); return r.json; };

// ------------------------------------------------------------------ OAuth
prueba('metadatos: recurso = URL exacta del conector, PKCE S256, CIMD y cliente público', async () => {
    const m = OA.metadatos({ base: 'https://rubikbolivia.com', recurso: 'https://rubikbolivia.com/mcp' });
    assert.equal(m.recurso.resource, 'https://rubikbolivia.com/mcp');
    assert.deepEqual(m.recurso.authorization_servers, ['https://rubikbolivia.com']);
    assert.deepEqual(m.servidor.code_challenge_methods_supported, ['S256']);
    assert.equal(m.servidor.client_id_metadata_document_supported, true);
    assert.ok(m.servidor.token_endpoint_auth_methods_supported.includes('none'));
});

prueba('registro dinámico: solo redirect de claude.ai o loopback', async () => {
    const ent = crearEntorno();
    const r = await OA.registrar(ent.dep, { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], client_name: 'Claude' });
    assert.match(r.client_id, /^rbk_/);
    await assert.rejects(OA.registrar(ent.dep, { redirect_uris: ['https://malo.example/cb'] }), /invalid_redirect_uri|Solo se aceptan/);
    await assert.rejects(OA.registrar(ent.dep, { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_basic' }));
    assert.ok(OA.redirectPermitido('http://127.0.0.1:53111/callback'));
    assert.ok(!OA.redirectPermitido('https://claude.ai.malo.example/api/mcp/auth_callback'));
});

prueba('login completo: código → token → acceso; PKCE y un solo uso', async () => {
    const ent = crearEntorno();
    const cli = await OA.registrar(ent.dep, { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    const pk = PKCE();
    const ini = await OA.iniciarAutorizacion(ent.dep, ent.cfg, { response_type: 'code', client_id: cli.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: pk.challenge, code_challenge_method: 'S256', state: 'xyz', resource: ent.cfg.recurso });
    assert.ok(ini.solicitud);
    const fin = await OA.completarAutorizacion(ent.dep, ent.cfg, { solicitud: ini.solicitud, decision: 'permitir', id_token: 'idtoken:renzo' });
    const u = new URL(fin.redirect);
    assert.equal(u.origin + u.pathname, 'https://claude.ai/api/mcp/auth_callback');
    assert.equal(u.searchParams.get('state'), 'xyz');
    assert.equal(u.searchParams.get('iss'), ent.cfg.base);
    const code = u.searchParams.get('code');
    // la solicitud es de un solo uso
    await assert.rejects(OA.completarAutorizacion(ent.dep, ent.cfg, { solicitud: ini.solicitud, decision: 'permitir', id_token: 'idtoken:renzo' }), /venció/);
    // verifier equivocado
    const base = { grant_type: 'authorization_code', code, client_id: cli.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', resource: ent.cfg.recurso };
    await assert.rejects(OA.token(ent.dep, ent.cfg, { ...base, code_verifier: 'x'.repeat(50) }), (e) => e.error === 'invalid_grant');
    // el código ya se gastó en el intento fallido: un código se usa una sola vez
    await assert.rejects(OA.token(ent.dep, ent.cfg, { ...base, code_verifier: pk.verifier }), (e) => e.error === 'invalid_grant');
    // de nuevo, bien
    const t = await tokenPara(ent, 'renzo', cli.client_id);
    assert.equal(t.token_type, 'Bearer');
    assert.equal(t.expires_in, 3600);
    const acc = await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t.access_token}`);
    assert.equal(acc.uid, 'renzo');
    // en la base solo quedan hashes
    assert.ok(!JSON.stringify(ent.almacen.datos.mcp_oauth).includes(t.access_token));
    assert.ok(!JSON.stringify(ent.almacen.datos.mcp_oauth).includes(t.refresh_token));
});

prueba('login: rechazo sin token, con token inválido, vencido y fuera de la lista blanca', async () => {
    const ent = crearEntorno();
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, undefined), null);
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, 'Bearer ' + 'a'.repeat(43)), null);
    // cuenta que no está en /acceso/hub: no recibe código
    const cli = await OA.registrar(ent.dep, { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    const pk = PKCE();
    const ini = await OA.iniciarAutorizacion(ent.dep, ent.cfg, { response_type: 'code', client_id: cli.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: pk.challenge, code_challenge_method: 'S256' });
    const fin = await OA.completarAutorizacion(ent.dep, ent.cfg, { solicitud: ini.solicitud, decision: 'permitir', id_token: 'idtoken:intruso' });
    assert.equal(new URL(fin.redirect).searchParams.get('error'), 'access_denied');
    assert.equal(new URL(fin.redirect).searchParams.get('code'), null);
    // ID token falso
    const ini2 = await OA.iniciarAutorizacion(ent.dep, ent.cfg, { response_type: 'code', client_id: cli.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: pk.challenge, code_challenge_method: 'S256' });
    await assert.rejects(OA.completarAutorizacion(ent.dep, ent.cfg, { solicitud: ini2.solicitud, decision: 'permitir', id_token: 'cualquier-cosa' }), /verificar tu sesión/);
    // token bueno, pero vence
    const t = await tokenPara(ent, 'renzo', cli.client_id);
    ent.avanzar(61 * 60 * 1000);
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t.access_token}`), null);
    // token bueno, pero sacan al usuario de la lista blanca
    const t2 = await tokenPara(ent, 'renzo', cli.client_id);
    ent.almacen.datos.acceso.hub.renzo = false;
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t2.access_token}`), null);
});

prueba('authorize: redirect ajena, sin PKCE o resource de otro servidor', async () => {
    const ent = crearEntorno();
    const cli = await OA.registrar(ent.dep, { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    const base = { response_type: 'code', client_id: cli.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: PKCE().challenge, code_challenge_method: 'S256' };
    await assert.rejects(OA.iniciarAutorizacion(ent.dep, ent.cfg, { ...base, redirect_uri: 'https://malo.example/cb' }), /redirect_uri/);
    assert.match((await OA.iniciarAutorizacion(ent.dep, ent.cfg, { ...base, code_challenge_method: 'plain' })).redirect, /error=invalid_request/);
    assert.match((await OA.iniciarAutorizacion(ent.dep, ent.cfg, { ...base, resource: 'https://otro.example/mcp' })).redirect, /error=invalid_target/);
    await assert.rejects(OA.iniciarAutorizacion(ent.dep, ent.cfg, { ...base, client_id: 'rbk_noexiste_noexiste_1' }), /client_id/);
});

prueba('CIMD: documento de Claude válido; host ajeno o client_id distinto se rechazan', async () => {
    const url = 'https://claude.ai/oauth/claude-code-client-metadata';
    const ent = crearEntorno({ documentos: { [url]: { client_id: url, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' },
        'https://claude.ai/otro': { client_id: 'https://claude.ai/distinto', redirect_uris: ['http://localhost/callback'] } } });
    const ini = await OA.iniciarAutorizacion(ent.dep, ent.cfg, { response_type: 'code', client_id: url, redirect_uri: 'http://localhost:51234/callback', code_challenge: PKCE().challenge, code_challenge_method: 'S256' });
    assert.equal(ini.cliente, 'claude.ai');
    await assert.rejects(OA.obtenerCliente(ent.dep, 'https://malo.example/cliente.json'), /solo acepta/);
    await assert.rejects(OA.obtenerCliente(ent.dep, 'https://claude.ai/otro'), /no coincide/);
    assert.equal(ent.traidos.includes('https://malo.example/cliente.json'), false, 'no se va a buscar un host ajeno');
});

prueba('refresh: rota; reusar uno viejo corta toda la conexión; revocar', async () => {
    const ent = crearEntorno();
    const cli = await OA.registrar(ent.dep, { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    const t1 = await tokenPara(ent, 'renzo', cli.client_id);
    const t2 = await OA.token(ent.dep, ent.cfg, { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: cli.client_id });
    assert.notEqual(t2.refresh_token, t1.refresh_token);
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t1.access_token}`), null, 'el acceso viejo se borra al rotar');
    assert.ok(await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t2.access_token}`));
    await assert.rejects(OA.token(ent.dep, ent.cfg, { grant_type: 'refresh_token', refresh_token: t1.refresh_token }), (e) => e.error === 'invalid_grant');
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t2.access_token}`), null, 'reuso → familia revocada');
    const t3 = await tokenPara(ent, 'renzo', cli.client_id);
    await OA.revocar(ent.dep, { token: t3.refresh_token });
    assert.equal(await OA.verificarAcceso(ent.dep, ent.cfg, `Bearer ${t3.access_token}`), null);
    await assert.rejects(OA.token(ent.dep, ent.cfg, { grant_type: 'refresh_token', refresh_token: t3.refresh_token }), (e) => e.error === 'invalid_grant');
});

// ------------------------------------------------------------------ herramientas
prueba('clientes y proyectos: crear, no duplicar, listar con estado y total', async () => {
    const ent = crearEntorno();
    const c = await ok(ent, 'crear_cliente', { nombre: 'Cervecería Demo', rubro: 'bebidas' });
    assert.equal(c.creado, true);
    const dup = await ok(ent, 'crear_cliente', { nombre: 'cerveceria demo' });
    assert.equal(dup.creado, false);
    assert.equal(dup.ya_existe.cid, c.cid);
    const l = await ok(ent, 'listar_clientes', { texto: 'cerve' });
    assert.ok(l.clientes.some((x) => x.cid === c.cid));
    const p = await ok(ent, 'crear_proyecto', { cid: c.cid, nombre: 'Stand feria demo', mes: '2026-11' });
    assert.equal(p.estado, 'cotizacion');
    assert.equal(ent.almacen.datos.proyectos[c.cid][p.pid].fecha_creacion, '2026-11-01T00:00:00.000Z');
    assert.equal((await ok(ent, 'crear_proyecto', { cid: c.cid, nombre: 'STAND FERIA DEMO' })).creado, false);
    const lp = await ok(ent, 'listar_proyectos', { cid: 'cliDemo' });
    const pd = lp.proyectos.find((x) => x.pid === 'proyDemo');
    assert.equal(pd.estado, 'produccion');
    assert.equal(pd.total, 1500);
    assert.equal(pd.fuera_del_total, 1);
    assert.equal((await llamar(ent, 'crear_proyecto', { cid: 'noexiste', nombre: 'X y' })).error, true);
});

prueba('ver_presupuesto: ítems con total y el APU de uno con su origen', async () => {
    const ent = crearEntorno();
    const r = await ok(ent, 'ver_presupuesto', { cid: 'cliDemo', pid: 'proyDemo', item: 'itExistente' });
    assert.equal(r.total, 1500);
    assert.equal(r.filas[0].capitulo, 'MOBILIARIO');
    assert.equal(r.detalle.desc, 'Mesa demo');
    assert.equal(r.detalle.mat[0][1], 'MDF 18 mm');
});

prueba('flujo de cotización: abrir → registrar lo del dueño → borrador con origen → aplicar solo con confirmación', async () => {
    const ent = crearEntorno();
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', titulo: 'Mostrador demo' });
    assert.ok(ab.conv && ab.nueva);
    assert.match(ab.contexto, /Normas constructivas/);
    assert.match(ab.contexto, /Mesa demo/, 'el presupuesto actual va en el contexto para no duplicar');
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv: ab.conv };
    // sin origen: rechazado por la misma validación del agente de la app
    const malo = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'capitulo', nombre: 'Stand' }, { op: 'item', capitulo: 'Stand', desc: 'Mostrador', und: 'pza', cant: 1 }, { op: 'fila', item: 'Mostrador', tipo: 'mat', d: 'MDF', clave: 'MDF_18', q: 3 }] });
    assert.equal(malo.rechazadas.length, 1);
    assert.match(malo.rechazadas[0].motivo, /origen/);
    // dueño: inventado no vale
    const inv = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'fila', item: 'Mostrador', tipo: 'mat', d: 'MDF', clave: 'MDF_18', q: 3, origen_q: 'dueño:-Kinventado' }] });
    assert.equal(inv.rechazadas.length, 1);
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'Van 3 planchas de MDF 18 para el mostrador' });
    assert.equal(m.origen, `dueño:${m.id}`);
    const b = await ok(ent, 'armar_borrador', { ...C, operaciones: [
        { op: 'fila', item: 'Mostrador', tipo: 'mat', d: 'MDF 18', clave: 'MDF_18', q: 3, origen_q: m.origen, p: 1 },
        { op: 'item', item: 'Mostrador', id: malo.borrador.capitulos[0].items[0].id, capitulo: 'Stand', desc: 'Mostrador', caracteristicas: [{ texto: 'Mostrador en MDF con acabado blanco' }] },
    ] });
    assert.equal(b.rechazadas.length, 0, JSON.stringify(b.rechazadas));
    const fila = b.borrador.capitulos[0].items[0].mat[0];
    assert.equal(fila[3], 250, 'el precio sale de la base aunque se mande otro');
    // el mensaje quedó en la conversación de la app
    const msgs = ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.conversaciones[ab.conv].conversacion.mensajes;
    assert.equal(msgs[m.id].rol, 'dueno');
    assert.equal(msgs[m.id].via, 'claude');
    const vb = await ok(ent, 'ver_borrador', C);
    assert.ok(vb.total > 0);
    // aplicar sin confirmación o con un mensaje que no es del dueño: no
    assert.equal((await llamar(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: 'dueño:-Knoexiste' })).error, true);
    assert.equal((await llamar(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: 'aplicalo' })).error, true);
    assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.length, 3, 'nada cambió');
    const conf = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'Dale, aplicalo al presupuesto' });
    const ap = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: conf.origen });
    assert.equal(ap.agregados, 1);
    const items = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items;
    assert.equal(items[0].desc, undefined); assert.equal(items[1].desc, 'Mesa demo', 'lo que había no se movió');
    const nuevo = items.find((x) => x.type === 'item' && x.origen === 'agente');
    assert.equal(nuevo.agente.conv, ab.conv);
    assert.equal(nuevo.feat, '• Mostrador en MDF con acabado blanco');
    // respaldo antes de aplicar
    const dia = Object.keys(ent.almacen.datos.respaldos_agente)[0];
    const resp = Object.values(ent.almacen.datos.respaldos_agente[dia])[0];
    assert.equal(JSON.parse(resp.antes).length, 3);
    // reaplicar: se actualiza en su lugar, no se duplica
    const ap2 = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: conf.origen });
    assert.equal(ap2.agregados, 0); assert.equal(ap2.actualizados, 1);
    // retomar la conversación en el mismo chat
    const re = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', conv: ab.conv });
    assert.equal(re.nueva, false);
    assert.ok(re.borrador.total > 0);
});

prueba('lectura de un PDF del chat: su id sirve para citar una cota del plano', async () => {
    const ent = crearEntorno();
    const { conv } = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv };
    const a = await ok(ent, 'registrar_lectura_de_archivo', { ...C, nombre: 'planos-demo.pdf', tipo: 'pdf', resumen: 'p.2: mostrador 1,80 m de frente' });
    const b = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'capitulo', nombre: 'Stand' }, { op: 'item', capitulo: 'Stand', desc: 'Mostrador', und: 'pza' },
        { op: 'fila', item: 'Mostrador', tipo: 'mat', d: 'Canto', clave: 'CANTO_PVC', q: 1.8, origen_q: `cota_plano:${a.id} p.2 "1,80 m"` }] });
    assert.equal(b.rechazadas.length, 0, JSON.stringify(b.rechazadas));
    assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.adjuntos[a.id].sin_archivo, true);
});

prueba('cada herramienta toca solo lo suyo: otro proyecto, otra conversación y nodos ajenos', async () => {
    const ent = crearEntorno();
    const { conv } = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    // la conversación es de otro proyecto
    assert.equal((await llamar(ent, 'ver_borrador', { cid: 'cliDemo', pid: 'proyOtro', conv })).error, true);
    // "principal" solo existe si el chat de la app tiene algo (acá no)
    assert.equal((await llamar(ent, 'ver_borrador', { cid: 'cliDemo', pid: 'proyDemo', conv: 'principal' })).error, true);
    // ids con caracteres raros
    assert.equal((await llamar(ent, 'ver_presupuesto', { cid: 'cliDemo/../x', pid: 'proyDemo' })).error, true);
    // el almacén acotado no deja salir de su lista
    const al = acotar(ent.almacen, H.RUTAS.agente('cliDemo', 'proyDemo'));
    await assert.rejects(al.leer('proyectos/cliDemo/proyDemo/pagos'), /no tiene acceso/);
    await assert.rejects(al.escribir('proyectos/cliDemo/proyOtro/agente/x', 1), /no tiene acceso/);
    await assert.rejects(acotar(ent.almacen, H.RUTAS.clientes()).leer('proyectos'), /no tiene acceso/);
    // la memoria no se borra desde Claude
    assert.equal((await llamar(ent, 'memoria', { accion: 'borrar', id: 'x' })).error, true);
    // entrada inválida
    const r = await llamar(ent, 'armar_borrador', { cid: 'cliDemo', pid: 'proyDemo', conv, operaciones: 'no' });
    assert.match(r.texto, /entrada_invalida/);
    // nadie escribió en pagos ni en otro proyecto
    assert.deepEqual(ent.almacen.datos.proyectos.cliDemo.proyDemo.pagos, { a: { monto: 1 } });
});

prueba('buscar_base y guardar_en_base: lo mismo que el agente, con la confirmación del dueño', async () => {
    const ent = crearEntorno();
    const r = await ok(ent, 'buscar_base', { texto: 'mdf' });
    assert.equal(r.resultados[0].origen, 'base:materiales/MDF_18');
    const { conv } = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv };
    assert.equal((await llamar(ent, 'guardar_en_base', { ...C, nodo: 'materiales', clave: 'LONA_DEMO', datos: { n: 'Lona demo', u: 'm2', p: 30 }, confirmacion: 'dueño:-Knada' })).error, true);
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'Guardá la lona demo a 30 Bs el m2' });
    const g = await ok(ent, 'guardar_en_base', { ...C, nodo: 'materiales', clave: 'LONA_DEMO', datos: { n: 'Lona demo', u: 'm2', p: 30 }, confirmacion: m.origen });
    assert.equal(g.origen, 'base:materiales/LONA_DEMO');
    assert.ok(Object.values(ent.almacen.datos.base_datos.historial_cambios).some((h) => h.ruta === 'base_datos/materiales/LONA_DEMO'));
});

prueba('guardar_en_base con el token de la oficina: solo materiales y mano_obra, sin reemplaza, con la aprobación del dueño', async () => {
    const SV = require('../../functions/mcp/servicio.js');
    const ent = crearEntorno();
    const svc = Object.assign({ nombre: 'oficina' }, SV.SERVICIOS.oficina);
    const T = SV.acotarHerramientas(H, svc);
    assert.ok(T.definiciones().some((d) => d.name === 'guardar_en_base'));
    const ll = async (n, e) => { const r = await T.llamar(ent.almacen, svc.uid, n, e); return { error: !!r.isError, txt: r.content[0].text, json: (() => { try { return JSON.parse(r.content[0].text); } catch (x) { return null; } })() }; };
    const { json: ab } = await ll('abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv: ab.conv };
    const dato = { nodo: 'materiales', clave: 'MDF_18', datos: { p: 275 } };
    const antes = ent.almacen.datos.base_datos.materiales.MDF_18.p;
    // sin la aprobación del dueño registrada en la conversación → error
    const sin = await ll('guardar_en_base', { ...C, ...dato, confirmacion: 'dueño:-Knada' });
    assert.ok(sin.error, 'sin dueño:<id> válido');
    assert.ok((await ll('guardar_en_base', { ...C, ...dato })).error, 'sin confirmación');
    const { json: m } = await ll('registrar_mensaje_del_dueno', { ...C, texto: 'Aprobado: MDF 18 mm a 275 Bs la plancha (Ferretería Demo)' });
    // con reemplaza → error, aunque la aprobación sea válida
    const rep = await ll('guardar_en_base', { ...C, ...dato, reemplaza: ['CANTO_PVC'], confirmacion: m.origen });
    assert.ok(rep.error && /reemplazar/.test(rep.txt), rep.txt);
    assert.ok(ent.almacen.datos.base_datos.materiales.CANTO_PVC, 'no se borró nada');
    // nodos que no son materiales ni mano_obra → error
    for (const nodo of ['oficios', 'rendimientos', 'receta']) {
        const r = await ll('guardar_en_base', { ...C, nodo, clave: 'MDF_18', datos: { nombre: 'x' }, confirmacion: m.origen });
        assert.ok(r.error && /materiales o mano_obra/.test(r.txt), nodo);
    }
    assert.equal(ent.almacen.datos.base_datos.materiales.MDF_18.p, antes, 'nada cambió hasta acá');
    // materiales con la aprobación del dueño → guarda y deja historial
    const g = await ll('guardar_en_base', { ...C, ...dato, confirmacion: m.origen });
    assert.equal(g.error, false, g.txt);
    assert.equal(ent.almacen.datos.base_datos.materiales.MDF_18.p, 275);
    const h = Object.values(ent.almacen.datos.base_datos.historial_cambios).find((x) => x.ruta === 'base_datos/materiales/MDF_18');
    assert.ok(h); assert.deepEqual(h.cambios.p, { antes, despues: 275 }); assert.equal(h.confirmacion, m.origen, 'el historial apunta al mensaje del dueño con la aprobación');
    // mano_obra también, y reemplaza vacío no molesta
    assert.equal((await ll('guardar_en_base', { ...C, nodo: 'mano_obra', clave: 'CARPINTERIA', datos: { p: 85 }, reemplaza: [], confirmacion: m.origen })).error, false);
    assert.equal(ent.almacen.datos.base_datos.mano_obra.CARPINTERIA.p, 85);
});

prueba('borrar_de_base: dar de baja sin reemplazo, solo con la confirmación del dueño', async () => {
    const ent = crearEntorno();
    const { conv } = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv };
    const pedido = { ...C, nodo: 'materiales', claves: ['CANTO_PVC'], motivo: 'inventado, no lo usamos' };
    assert.equal((await llamar(ent, 'borrar_de_base', { ...pedido, confirmacion: 'dueño:-Knada' })).error, true);
    assert.ok(ent.almacen.datos.base_datos.materiales.CANTO_PVC);
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'Borrá el canto PVC, es inventado' });
    const r = await ok(ent, 'borrar_de_base', { ...pedido, confirmacion: m.origen });
    assert.equal(r.dados_de_baja[0].clave, 'CANTO_PVC');
    assert.equal(ent.almacen.datos.base_datos.materiales.CANTO_PVC, undefined);
    const h = Object.values(ent.almacen.datos.base_datos.historial_cambios).find((x) => x.ruta === 'base_datos/materiales/CANTO_PVC');
    assert.equal(h.borrado.n, 'Canto PVC blanco'); assert.equal(h.confirmacion, m.origen);
    assert.ok(ent.almacen.datos.base_datos.materiales.MDF_18, 'lo demás queda');
    // desde el 11/12 el token de la oficina también la tiene (pedido de Renzo: todas), siempre con la confirmación dueño:<id>
    const SV = require('../../functions/mcp/servicio.js');
    assert.ok(SV.acotarHerramientas(H, Object.assign({ nombre: 'oficina' }, SV.SERVICIOS.oficina)).definiciones().some((d) => d.name === 'borrar_de_base'));
});

prueba('ajustar una cotización vieja: listar_cotizaciones y retomar la conversación principal desde un ítem', async () => {
    const ent = crearEntorno();
    const { n, item } = await cotizacionViejaDeLaApp(ent);
    assert.equal(item.agente.conv, 'principal');
    const nueva = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', titulo: 'Otra cosa' });
    const l = await ok(ent, 'listar_cotizaciones', { cid: 'cliDemo', pid: 'proyDemo' });
    const pr = l.cotizaciones.find((c) => c.conv === 'principal');
    assert.ok(pr, 'la principal aparece aunque no tenga meta');
    assert.equal(pr.items_en_presupuesto[0].desc, 'Mostrador');
    assert.equal(pr.aplicado.version, pr.borrador.version);
    assert.equal(l.cotizaciones.find((c) => c.conv === nueva.conv).origen, 'Claude');
    // retomar desde el ítem del presupuesto (por posición y por id)
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', item: String(n) });
    assert.equal(ab.conv, 'principal');
    assert.equal(ab.nueva, false);
    assert.equal(ab.item_en_foco.desc, 'Mostrador');
    assert.equal((await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', item: item.id })).conv, 'principal');
    assert.ok(ab.ultimos_mensajes.some((m) => m.id === '-Kapp1'));
    // un ítem cargado a mano no tiene conversación
    assert.match((await llamar(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', item: 'itExistente' })).texto, /no lo creó el Agente/);
    // corregir en el lugar: el agente de la app se entera en su próximo turno
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { cid: 'cliDemo', pid: 'proyDemo', conv: 'principal', texto: 'sin masillado ni pintura' });
    const b = await ok(ent, 'armar_borrador', { cid: 'cliDemo', pid: 'proyDemo', conv: 'principal', operaciones: [{ op: 'quitar', item: item.id, tipo: 'mo', fila: 1 }] });
    assert.equal(b.aplicadas, 1);
    const ed = Object.values(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.conversacion.ediciones);
    assert.match(ed[0].texto, /^Desde Claude: 1 cambios/);
    // y una conversación que no existe sigue rechazada
    assert.equal((await llamar(ent, 'ver_borrador', { cid: 'cliDemo', pid: 'proyOtro', conv: 'principal' })).error, true);
    void m;
});

prueba('versión económica: nueva_version crea la versión en el presupuesto, aplicar entra en ella, activar/aprobar con el sí del dueño; apagar solo con propuesta → confirmación', async () => {
    const ent = crearEntorno();
    const { item } = await cotizacionViejaDeLaApp(ent);
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const totalAntes = (await ok(ent, 'ver_presupuesto', P)).total;
    const v = await ok(ent, 'nueva_version', { ...P, conv: 'principal', titulo: 'Versión 2 – económica', items_a_copiar: 'todos' });
    assert.notEqual(v.conv, 'principal');
    const it2 = v.borrador.capitulos[0].items[0];
    assert.notEqual(it2.id, item.id, 'ids nuevos: al aplicar entra aparte');
    assert.equal(v.borrador.capitulos[0].nombre, 'Stand', 'los capítulos ya no se renombran: la versión los separa');
    assert.equal(v.version_presupuesto.version_id, 'v2');
    assert.equal(v.version_presupuesto.estado, 'borrador');
    assert.ok(v.version_presupuesto.respaldo, 'respaldo antes de crear la versión');
    assert.deepEqual(v.versiones.map((x) => [x.version_id, x.estado]), [['v1', 'activa'], ['v2', 'borrador']]);
    const pres = () => ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto;
    const copia = Object.values(pres().items).find((x) => x.id === it2.id);
    assert.ok(copia, 'la fila copiada en la versión nueva tiene el id del borrador nuevo');
    assert.equal(copia.version_id, 'v2'); assert.equal(copia.agente.conv, v.conv);
    assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.conversaciones_meta[v.conv].version_id, 'v2');
    const C = { ...P, conv: v.conv };
    // la versión anterior quedó intacta
    assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.borrador.capitulos[0].items[0].id, item.id);
    // los orígenes dueño: de la versión anterior siguen valiendo en la copia
    const b = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'fila', item: it2.id, tipo: 'mat', d: 'MDF 18', clave: 'MDF_18', q: 2, origen_q: 'dueño:-Kapp1', reemplaza: 1 }, { op: 'quitar', item: it2.id, tipo: 'mo', fila: 1 }] });
    assert.equal(b.rechazadas.length, 0, JSON.stringify(b.rechazadas));
    // el "aplicalo" copiado de la versión anterior no sirve: hay que confirmar de nuevo
    const copiado = Object.entries(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.conversaciones[v.conv].conversacion.mensajes).find(([, m]) => m.texto === 'aplicalo')[0];
    assert.match((await llamar(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: `dueño:${copiado}` })).texto, /versión anterior/);
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicá la económica' });
    const nFilas = Object.keys(pres().items).length;
    const ap = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: si.origen });
    assert.equal(ap.agregados, 0, 'actualiza la fila de la versión nueva en su lugar');
    assert.equal(ap.actualizados, 1);
    assert.equal(Object.keys(pres().items).length, nFilas, 'no duplica');
    assert.equal(ap.version_anterior, undefined, 'con versiones no hace falta apagar la anterior');
    assert.equal(ap.version.version_id, 'v2'); assert.equal(ap.version.suma_al_proyecto, false);
    const items = () => Object.values(pres().items);
    assert.equal(items().filter((x) => x.desc === 'Mostrador').length, 2, 'las dos versiones en el presupuesto');
    assert.equal(items().find((x) => x.id === item.id).pu, item.pu, 'la V1 quedó intacta');
    // la versión borrador no suma: el total del proyecto sigue igual
    const vp = await ok(ent, 'ver_presupuesto', P);
    assert.equal(vp.total, totalAntes); assert.equal(vp.version.version_id, 'v1');
    assert.ok(vp.filas.every((f) => f.capitulo || f.id !== it2.id), 'solo filas de la versión de trabajo');
    const v2 = await ok(ent, 'ver_presupuesto', { ...P, version: 'v2' });
    assert.equal(v2.version.suma_al_proyecto, false);
    assert.ok(v2.filas.some((f) => f.id === it2.id));
    assert.equal((await ok(ent, 'ver_presupuesto', { ...P, version: 'todas' })).filas.filter((f) => f.desc === 'Mostrador').length, 2);
    const lp = (await ok(ent, 'listar_proyectos', { cid: 'cliDemo' })).proyectos.find((x) => x.pid === 'proyDemo');
    assert.deepEqual(lp.versiones.map((x) => x.version_id), ['v1', 'v2']); assert.equal(lp.total, totalAntes);
    // activar / aprobar: solo con el sí del dueño, con respaldo
    assert.match((await llamar(ent, 'activar_version', { ...C, version_id: 'v2', confirmacion: 'dueño:-Kinventado' })).texto, /confirmación del dueño/);
    const act = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'activá la económica' });
    const ac = await ok(ent, 'activar_version', { ...C, version_id: 'v2', confirmacion: act.origen });
    assert.equal(ac.de_trabajo, 'v2'); assert.ok(ac.respaldo);
    assert.equal((await ok(ent, 'ver_presupuesto', P)).total, v2.total, 'ahora suma la económica');
    assert.equal(pres().versiones.v1.estado, 'borrador');
    const apr = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aprobala' });
    const ab = await ok(ent, 'aprobar_version', { ...C, version_id: 'v2', confirmacion: apr.origen });
    assert.equal(pres().versiones.v2.estado, 'aprobada'); assert.equal(pres().versiones.v1.estado, 'archivada');
    assert.equal(ab.de_trabajo, 'v2');
    // con una aprobada, activar otra no se puede
    assert.match((await llamar(ent, 'activar_version', { ...C, version_id: 'v1', confirmacion: apr.origen })).texto, /aprobada/);
    // volver a la V1 (para seguir con la prueba de apagar): aprobarla
    const vuelta = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'mejor aprobá la original' });
    await ok(ent, 'aprobar_version', { ...C, version_id: 'v1', confirmacion: vuelta.origen });
    assert.equal(pres().versiones.v1.estado, 'aprobada');
    // paso 1: propuesta, no cambia nada
    const vieja = items().find((x) => x.id === item.id);
    const pr = await ok(ent, 'proponer_apagar_items', { ...P, items: [item.id], motivo: 'reemplazado por la Versión 2 – económica' });
    assert.ok(pr.propuesta);
    assert.equal(items().find((x) => x.id === item.id).activo, undefined, 'la propuesta no cambia nada');
    assert.ok(pr.efecto_en_total < 0);
    // una respuesta anterior a la propuesta no la confirma
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: si.origen })).texto, /posterior a la propuesta/);
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: 'dueño:-Kinventado' })).texto, /confirmación del dueño/);
    // paso 2: con el sí del dueño
    const dale = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí, apagá la versión anterior' });
    const cf = await ok(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: dale.origen });
    assert.equal(cf.cambiados, 1);
    assert.equal(items().find((x) => x.id === item.id).activo, false, 'apagado, no borrado');
    assert.ok(items().some((x) => x.id === item.id));
    assert.equal(cf.total, r2(totalAntes - vieja.pu * vieja.cant), 'el total (versión de trabajo, V1) ya no suma el ítem apagado');
    // respaldo del presupuesto antes de apagar
    const resp = Object.values(Object.values(ent.almacen.datos.respaldos_agente).pop()).find((x) => /confirmar_propuesta/.test(x.motivo));
    assert.ok(JSON.parse(resp.antes).find((x) => x.id === item.id).activo !== false);
    // un solo uso; y el mismo sí no confirma otra propuesta
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: dale.origen })).texto, /ya está aplicada/);
    const pr2 = await ok(ent, 'proponer_apagar_items', { ...P, items: [item.id], accion: 'prender', motivo: 'volver atrás' });
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr2.propuesta, confirmacion: dale.origen })).texto, /posterior|ya confirmó/);
    // se puede volver a prender, con otra confirmación
    const otra = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'prendela de nuevo' });
    await ok(ent, 'confirmar_propuesta', { ...C, propuesta: pr2.propuesta, confirmacion: otra.origen });
    assert.equal(items().find((x) => x.id === item.id).activo, true);
    // listar_cotizaciones muestra de qué versión salió
    const l = await ok(ent, 'listar_cotizaciones', P);
    assert.equal(l.cotizaciones.find((c) => c.conv === v.conv).basada_en, 'principal');
});

prueba('nueva_version copiar_items:false (versión vacía, sin duplicar), version_id en ver_presupuesto y proponer_apagar_items, huecos y recargos por ítem', async () => {
    const ent = crearEntorno();
    const { item } = await cotizacionViejaDeLaApp(ent);
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const pres = () => ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto;
    const v = await ok(ent, 'nueva_version', { ...P, conv: 'principal', titulo: 'V2 – desde cero', copiar_items: false });
    assert.equal(v.version_presupuesto.vacia, true); assert.equal(v.version_presupuesto.filas_copiadas, 0);
    assert.match(v.siguiente, /está vacía/);
    assert.equal(Object.values(pres().items).filter((x) => x && x.version_id === 'v2').length, 0, 'la versión nace vacía');
    const C = { ...P, conv: v.conv };
    const it2 = v.borrador.capitulos[0].items[0];
    // recargos de UN ítem (el dueño lo dejó distinto): cambia su pu, el resto sigue con los generales
    const pide = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'ese mostrador va con 30 de utilidad' });
    const sinRec = (await ok(ent, 'ver_borrador', C)).capitulos[0].items[0].pu;
    const rb = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'recargos', item: it2.id, util: 30, origen: pide.origen }] });
    assert.equal(rb.rechazadas.length, 0, JSON.stringify(rb.rechazadas));
    const conRec = (await ok(ent, 'ver_borrador', C)).capitulos[0].items[0];
    assert.notEqual(conRec.pu, sinRec, 'el pu usa los recargos del ítem');
    assert.match(conRec.recargos, /\/30 %/);
    const ok2 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo' });
    const ap = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: ok2.origen });
    assert.equal(ap.agregados, 1, 'entra una sola vez (sin la copia)');
    const enV2 = Object.values(pres().items).filter((x) => x && x.version_id === 'v2' && x.type !== 'chapter');
    assert.equal(enV2.length, 1, 'no se duplican los ítems');
    assert.equal(enV2[0].apu.util, 30, 'el APU del presupuesto lleva los recargos del ítem');
    // ver_presupuesto con version_id (alias de version)
    const vv = await ok(ent, 'ver_presupuesto', { ...P, version_id: 'v2' });
    assert.equal(vv.version.version_id, 'v2'); assert.ok(vv.filas.some((x) => x.id === it2.id));
    // huecos en la lista: n sigue siendo la posición real al proponer y al confirmar (no se corre nada)
    pres().items.splice(1, 0, null);
    const n2 = (await ok(ent, 'ver_presupuesto', { ...P, version_id: 'v2' })).filas.find((x) => x.id === it2.id).n;
    // proponer_apagar_items en una versión que NO es la activa, con "todos"
    assert.match((await llamar(ent, 'proponer_apagar_items', { ...P, items: ['todos'], motivo: 'x' })).texto, /version_id/);
    assert.match((await llamar(ent, 'proponer_apagar_items', { ...P, items: [item.id], motivo: 'x', version_id: 'v2' })).texto, /no hay un ítem .* en la versión v2/);
    const pr = await ok(ent, 'proponer_apagar_items', { ...P, items: ['todos'], motivo: 'probar', version_id: 'v2' });
    assert.equal(pr.version.version_id, 'v2'); assert.equal(pr.cambios.length, 1); assert.match(pr.cambios[0], new RegExp('n ' + n2 + ' '));
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí, apagala' });
    await ok(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: si.origen });
    const lista = V0(pres().items);
    assert.equal(lista[1], null, 'el hueco sigue en su lugar');
    assert.equal(lista[n2].id, it2.id); assert.equal(lista[n2].activo, false);
    assert.notEqual(lista.find((x) => x && x.id === item.id).activo, false, 'la V1 no se tocó');
});

prueba('caso Michelob: versión nueva SIN copia por defecto o eligiendo ítems, aplicar sin duplicar, version_id, eliminar con propuesta → sí del dueño', async () => {
    const ent = crearEntorno();
    const { item } = await cotizacionViejaDeLaApp(ent);
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const pres = () => ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto;
    const lista = () => V0(pres().items);
    // un ítem más en la V1 (a mano en la app), en su mismo capítulo
    pres().items.push({ type: 'item', id: 'aMano', desc: 'Panel a mano', cant: 2, und: 'pza', pu: 100 });
    const totalV1 = (await ok(ent, 'ver_presupuesto', P)).total;
    // por defecto: versión VACÍA
    const v = await ok(ent, 'nueva_version', { ...P, conv: 'principal', titulo: 'V2 – vacía' });
    assert.equal(v.version_presupuesto.vacia, true);
    assert.equal(lista().filter((x) => x && x.version_id === 'v2').length, 0);
    const C = { ...P, conv: v.conv };
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo' });
    const ap = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: si.origen });
    assert.equal(ap.agregados, 1); assert.equal(ap.version.version_id, 'v2');
    const enV2 = (await ok(ent, 'ver_presupuesto', { ...P, version_id: 'v2' }));
    assert.equal(enV2.filas.filter((f) => !f.capitulo).length, 1, 'sin duplicados');
    assert.equal((await ok(ent, 'ver_presupuesto', P)).total, totalV1, 'la V1 no cambió');
    // otra versión eligiendo 1 de los 2 ítems de la V1 (por id): copia ese y su capítulo
    const v3 = await ok(ent, 'nueva_version', { ...P, conv: 'principal', titulo: 'V3 – solo panel', items_a_copiar: ['aMano'] });
    assert.equal(v3.version_presupuesto.filas_copiadas, 2, 'el capítulo y el ítem elegido');
    const f3 = (await ok(ent, 'ver_presupuesto', { ...P, version_id: v3.version_presupuesto.version_id })).filas;
    assert.deepEqual(f3.map((f) => f.capitulo || f.desc), ['STAND', 'Panel a mano']);
    assert.match((await llamar(ent, 'nueva_version', { ...P, conv: 'principal', titulo: 'V4', items_a_copiar: ['noExiste'] })).texto, /No están/);
    // aplicar con version_id distinta a la de la conversación: no
    assert.match((await llamar(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: si.origen, version_id: 'v1' })).texto, /es de la versión v2/);
    // duplicados como en Michelob: aplico dos veces el mismo ítem a mano en la V2
    const dupe = lista().find((x) => x && x.version_id === 'v2' && x.type !== 'chapter');
    pres().items.push(Object.assign({}, dupe, { id: 'dupe1' }));
    const conDup = (await ok(ent, 'ver_presupuesto', { ...P, version_id: 'v2' })).total;
    const nDup = lista().findIndex((x) => x && x.id === 'dupe1');
    const antesIds = lista().map((x) => x && x.id);
    // eliminar: el ítem tiene que ser de esa versión
    assert.match((await llamar(ent, 'proponer_eliminar_items', { ...P, version_id: 'v2', items: [item.id], motivo: 'x' })).texto, /no hay un ítem .* en la versión v2/);
    const pr = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v2', items: ['dupe1'], motivo: 'duplicado' });
    assert.ok(pr.propuesta); assert.match(pr.eliminar[0], new RegExp(`n ${nDup} `));
    assert.equal(pr.capitulos_vacios, undefined, 'el capítulo todavía tiene otro ítem');
    assert.ok(lista()[nDup], 'proponer no cambia nada');
    // confirmar_propuesta no confirma una eliminación (y al revés)
    const s1 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí, borralo' });
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: s1.origen })).texto, /confirmar_eliminacion/);
    assert.match((await llamar(ent, 'confirmar_eliminacion', { ...C, propuesta: pr.propuesta, confirmacion: si.origen })).texto, /posterior a la propuesta/);
    const s2 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí, borrá el duplicado' });
    const ce = await ok(ent, 'confirmar_eliminacion', { ...C, propuesta: pr.propuesta, confirmacion: s2.origen });
    assert.equal(ce.eliminados, 1); assert.ok(ce.respaldo);
    assert.ok(lista()[nDup] == null, 'borrado'); assert.deepEqual(lista().slice(0, nDup).map((x) => x && x.id), antesIds.slice(0, nDup), 'nada se corre de lugar');
    assert.equal(ce.version.total, r2(conDup - dupe.pu * dupe.cant));
    assert.ok(JSON.parse(Object.values(Object.values(ent.almacen.datos.respaldos_agente).pop()).find((x) => /confirmar_eliminacion/.test(x.motivo)).antes).some((x) => x && x.id === 'dupe1'), 'respaldo previo');
    assert.match((await llamar(ent, 'confirmar_eliminacion', { ...C, propuesta: pr.propuesta, confirmacion: s2.origen })).texto, /ya está aplicada/);
    // borrar el último ítem de un capítulo borra también el capítulo; los de la V1 quedan en su lugar
    const enV2b = (await ok(ent, 'ver_presupuesto', { ...P, version_id: 'v2' })).filas;
    const ultimo = enV2b.find((f) => !f.capitulo), cap = enV2b.find((f) => f.capitulo);
    const posV1 = lista().findIndex((x) => x && x.id === item.id);
    const pr2 = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v2', items: [String(ultimo.n)], motivo: 'empezar de nuevo' });
    assert.deepEqual(pr2.capitulos_vacios, [`n ${cap.n} «${cap.capitulo}»`]);
    const s3 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'dale' });
    const ce2 = await ok(ent, 'confirmar_eliminacion', { ...C, propuesta: pr2.propuesta, confirmacion: s3.origen });
    assert.equal(ce2.capitulos_eliminados, 1);
    assert.ok(lista()[cap.n] == null); assert.ok(lista()[ultimo.n] == null);
    assert.equal(lista().findIndex((x) => x && x.id === item.id), posV1, 'la V1 no se movió');
    assert.equal((await ok(ent, 'ver_presupuesto', P)).total, totalV1);
    // con licitación sobre el ítem: no propone sin confirmado_ataduras
    ent.almacen.datos.proyectos.cliDemo.proyDemo.licitaciones = { L1: { estado: 'aprobado', worker_name: 'Juan', tareas: { t1: { originIdx: posV1, desc: 'Mostrador' } } } };
    const pr3 = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v1', items: [item.id], motivo: 'x' });
    assert.equal(pr3.propuesta, null); assert.equal(pr3.requiere_confirmacion, true); assert.match(pr3.ataduras[0], /licitación «Juan»/);
    const pr4 = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v1', items: [item.id], motivo: 'x', confirmado_ataduras: true });
    assert.ok(pr4.propuesta); assert.ok(pr4.ataduras.length);
});

prueba('ordenar: proponer_ordenar → sí del dueño → confirmar_propuesta; mover ítems y capítulos, reubicar licitación, cronograma y artes; borrador con debajo_de y mover', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const proy = ent.almacen.datos.proyectos.cliDemo.proyDemo;
    proy.presupuesto.items.push({ type: 'chapter', id: 'capL', name: 'LETREROS' },
        { type: 'item', id: 'lA', desc: 'Letrero A', cant: 1, pu: 100 }, { type: 'item', id: 'bast', desc: 'Bastidor X', cant: 1, pu: 200 }, { type: 'item', id: 'lB', desc: 'Letrero B', cant: 1, pu: 300 });
    proy.licitaciones = { L1: { estado: 'aprobado', worker_name: 'Juan', tareas: { t1: { originIdx: 5, desc: 'Bastidor X' } } } };
    proy.gantt = { items: { 5: { subtasks: { s: { n: 'armar bastidor' } } } } };
    proy.artes_data = { 1: { arte: 'mesa' } };
    const { conv } = await ok(ent, 'abrir_cotizacion', P);
    const C = { ...P, conv };
    const ids = () => V0(proy.presupuesto.items).map((x) => x && (x.id || x.name));
    const totalAntes = (await ok(ent, 'ver_presupuesto', P)).total;
    // errores claros
    assert.match((await llamar(ent, 'proponer_ordenar', { ...P, movimientos: [{ item: 'noHay', capitulo: 'LETREROS' }], motivo: 'x' })).texto, /no hay un ítem noHay/);
    assert.match((await llamar(ent, 'proponer_ordenar', { ...P, movimientos: [{ item: 'lA', capitulo: 'MOBILIARIO', debajo_de: 'bast' }], motivo: 'x' })).texto, /no está en el capítulo/);
    assert.match((await llamar(ent, 'proponer_ordenar', { ...P, movimientos: [{ item: 'lA' }], motivo: 'x' })).texto, /indicá capitulo/);
    assert.equal((await ok(ent, 'proponer_ordenar', { ...P, movimientos: [{ item: 'bast', debajo_de: 'lA' }], motivo: 'x' })).propuesta, null, 'mismo orden: nada que proponer');
    // la mesa debajo del bastidor, en LETREROS; y LETREROS al inicio
    const pr = await ok(ent, 'proponer_ordenar', { ...P, movimientos: [{ item: 'itExistente', capitulo: 'LETREROS', debajo_de: 'bast' }, { capitulo: 'LETREROS', debajo_de_capitulo: 'inicio' }], motivo: 'mesa con el bastidor' });
    assert.ok(pr.propuesta); assert.equal(pr.cambios.length, 2);
    assert.deepEqual(pr.orden_resultante.map((c) => c.capitulo), ['n 0 LETREROS', 'n 5 MOBILIARIO']);
    assert.deepEqual(pr.orden_resultante[0].items, ['n 1 «Letrero A»', 'n 2 «Bastidor X»', 'n 3 «Mesa demo»', 'n 4 «Letrero B»']);
    assert.deepEqual(ids(), ['MOBILIARIO', 'itExistente', 'itApagado', 'capL', 'lA', 'bast', 'lB'], 'proponer no cambia nada');
    // confirmar: con el sí del dueño posterior
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí, ordenalo así' });
    const cf = await ok(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: si.origen });
    assert.ok(cf.respaldo);
    assert.deepEqual(ids(), ['capL', 'lA', 'bast', 'itExistente', 'lB', 'MOBILIARIO', 'itApagado']);
    assert.equal(proy.presupuesto.items.find((x) => x && x.id === 'itExistente').pu, 750, 'no cambia precios');
    assert.equal((await ok(ent, 'ver_presupuesto', P)).total, totalAntes, 'el total no cambia');
    assert.equal(proy.licitaciones.L1.tareas.t1.originIdx, 2, 'la licitación sigue apuntando al bastidor');
    assert.ok(proy.gantt.items[2] && !proy.gantt.items[5], 'el cronograma también');
    assert.deepEqual(proy.artes_data[3], { arte: 'mesa' }, 'y las artes');
    const vp = await ok(ent, 'ver_presupuesto', P);
    assert.deepEqual(vp.filas.map((f) => [f.n, f.capitulo || f.desc]), [[0, 'LETREROS'], [1, 'Letrero A'], [2, 'Bastidor X'], [3, 'Mesa demo'], [4, 'Letrero B'], [5, 'MOBILIARIO'], [6, 'Opcional demo']], 'n real después de mover');
    const resp = Object.values(Object.values(ent.almacen.datos.respaldos_agente).pop()).find((x) => /ordenar/.test(x.motivo));
    assert.equal(JSON.parse(resp.referencias_antes).licitaciones.L1.tareas.t1.originIdx, 5, 'respaldo con las referencias de antes');
    // si el presupuesto cambia antes de confirmar, no se aplica
    const pr2 = await ok(ent, 'proponer_ordenar', { ...P, movimientos: [{ item: 'lB', posicion: 'inicio' }], motivo: 'x' });
    proy.presupuesto.items[1].desc = 'Letrero A editado';
    const si2 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'dale' });
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr2.propuesta, confirmacion: si2.origen })).texto, /cambió/);
    // borrador: debajo_de un ítem del PRESUPUESTO (las patas debajo del bastidor) → al aplicar entra ahí, no al final
    const msg = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'agregá patas para el bastidor, 4 piezas' });
    const ab = await ok(ent, 'armar_borrador', { ...C, operaciones: [
        { op: 'capitulo', nombre: 'Agregados' },
        { op: 'item', capitulo: 'Agregados', desc: 'Patas para bastidor X', und: 'pza', cant: 4, cant_origen: msg.origen, debajo_de: 'bast', caracteristicas: [{ texto: 'Patas metálicas' }] },
        { op: 'fila', item: 'Patas para bastidor X', tipo: 'mat', d: 'MDF 18', clave: 'MDF_18', q: 1, origen_q: msg.origen },
        { op: 'item', capitulo: 'Agregados', desc: 'Base', und: 'pza', caracteristicas: [{ texto: 'Base de apoyo' }] },
        { op: 'fila', item: 'Base', tipo: 'mat', d: 'MDF 18', clave: 'MDF_18', q: 1, origen_q: msg.origen },
        { op: 'item', capitulo: 'Agregados', desc: 'Tapa', und: 'pza', caracteristicas: [{ texto: 'Tapa superior' }], debajo_de: 'Base' },
        { op: 'fila', item: 'Tapa', tipo: 'mat', d: 'MDF 18', clave: 'MDF_18', q: 1, origen_q: msg.origen },
    ] });
    assert.equal(ab.rechazadas.length, 0, JSON.stringify(ab.rechazadas));
    const bor = await ok(ent, 'ver_borrador', C);
    assert.deepEqual(bor.capitulos[0].items.map((x) => x.desc), ['Patas para bastidor X', 'Base', 'Tapa']);
    // mover dentro del borrador: la Tapa al inicio
    const idTapa = bor.capitulos[0].items[2].id, idBase = bor.capitulos[0].items[1].id, idPatas = bor.capitulos[0].items[0].id;
    await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'mover', item: idTapa, posicion: 'inicio' }] });
    assert.deepEqual((await ok(ent, 'ver_borrador', C)).capitulos[0].items.map((x) => x.desc), ['Tapa', 'Patas para bastidor X', 'Base']);
    assert.match((await llamar(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'mover', item: idTapa }] })).texto + JSON.stringify((await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'mover', item: idTapa }] })).rechazadas), /indicá capitulo/);
    const sa = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo' });
    const ap = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: sa.origen });
    assert.equal(ap.agregados, 3); assert.ok(ap.orden && ap.orden.length, JSON.stringify(ap));
    const tras = ids();
    assert.equal(tras[tras.indexOf('bast') + 1], idPatas, 'las patas quedaron justo debajo del bastidor: ' + JSON.stringify(tras));
    assert.equal(proy.licitaciones.L1.tareas.t1.originIdx, tras.indexOf('bast'), 'la licitación sigue en el bastidor');
    // Tapa y Base en su capítulo nuevo, en el orden del borrador
    const fil = (await ok(ent, 'ver_presupuesto', P)).filas.map((f) => f.capitulo || f.desc);
    assert.deepEqual(fil.slice(fil.indexOf('AGREGADOS')), ['AGREGADOS', 'Tapa', 'Base'], JSON.stringify(fil));
    // reordenar en el borrador y volver a aplicar: el presupuesto se mueve igual
    await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'mover', item: idBase, posicion: 'inicio' }] });
    const sb = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo de nuevo' });
    const ap2 = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: sb.origen });
    assert.equal(ap2.agregados, 0);
    const fil2 = (await ok(ent, 'ver_presupuesto', P)).filas.map((f) => f.capitulo || f.desc);
    assert.deepEqual(fil2.slice(fil2.indexOf('AGREGADOS')), ['AGREGADOS', 'Base', 'Tapa']);
    assert.equal(ids()[ids().indexOf('bast') + 1], idPatas);
});

prueba('capítulos: renombrar uno del presupuesto, borrar uno vacío o con ítems, "vacio" en ver_presupuesto y renombrar desde el borrador', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const proy = ent.almacen.datos.proyectos.cliDemo.proyDemo;
    proy.presupuesto.items[0].id = 'capMob';
    proy.presupuesto.items.push({ type: 'chapter', id: 'capExt', name: 'EXTRAS' }, { type: 'chapter', name: 'LETREROS' }, { type: 'item', id: 'lA', desc: 'Letrero A', cant: 1, pu: 100 }, { type: 'chapter', name: 'SIN ID' });
    const { conv } = await ok(ent, 'abrir_cotizacion', P);
    const C = { ...P, conv };
    const vp = await ok(ent, 'ver_presupuesto', P);
    const caps = vp.filas.filter((f) => f.capitulo);
    assert.deepEqual(caps.map((c) => [c.n, c.capitulo, c.id || null, !!c.vacio]), [[0, 'MOBILIARIO', 'capMob', false], [3, 'EXTRAS', 'capExt', true], [4, 'LETREROS', null, false], [6, 'SIN ID', null, true]]);
    // 1. renombrar (por nombre actual) → sí → confirmar_propuesta
    assert.match((await llamar(ent, 'proponer_renombrar_capitulo', { ...P, capitulo: 'NO EXISTE', nombre_nuevo: 'X' })).texto, /no hay un capítulo/);
    const pr = await ok(ent, 'proponer_renombrar_capitulo', { ...P, capitulo: 'extras', nombre_nuevo: 'PRE EVENTO DEL 17/12', motivo: 'pedido del dueño' });
    assert.ok(pr.propuesta); assert.match(pr.cambio, /«EXTRAS» → «PRE EVENTO DEL 17\/12»/);
    assert.equal(proy.presupuesto.items[3].name, 'EXTRAS', 'proponer no cambia nada');
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí, renombralo' });
    const cf = await ok(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: si.origen });
    assert.ok(cf.respaldo);
    assert.equal(proy.presupuesto.items[3].name, 'PRE EVENTO DEL 17/12');
    assert.equal(proy.presupuesto.items[3].id, 'capExt');
    // 2a. borrar capítulos vacíos (por n y por id) → confirmar_eliminacion
    const pe = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v1', items: ['capExt', '6'], motivo: 'capítulos vacíos' });
    assert.ok(pe.propuesta, JSON.stringify(pe)); assert.equal(pe.eliminar.length, 0); assert.equal(pe.capitulos_vacios.length, 2);
    const si2 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'dale, borralos' });
    const ce = await ok(ent, 'confirmar_eliminacion', { ...C, propuesta: pe.propuesta, confirmacion: si2.origen });
    assert.equal(ce.capitulos_eliminados, 2); assert.equal(ce.eliminados, 0);
    assert.ok(proy.presupuesto.items[3] == null && proy.presupuesto.items[6] == null, 'borrados dejando el hueco');
    assert.equal(proy.presupuesto.items[5].id, 'lA', 'nada se corre');
    // 2b. capítulo con ítems: pide decidir; con_sus_items los borra junto
    const pd = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v1', items: ['4'], motivo: 'x' });
    assert.equal(pd.propuesta, null); assert.ok(pd.requiere_decision);
    assert.deepEqual(pd.capitulos_con_items[0].items, ['n 5 «Letrero A» (Bs 100)']);
    const pc = await ok(ent, 'proponer_eliminar_items', { ...P, version_id: 'v1', items: ['4'], con_sus_items: true, motivo: 'ya no va' });
    assert.ok(pc.propuesta); assert.equal(pc.eliminar.length, 1); assert.deepEqual(pc.capitulos_vacios, ['n 4 «LETREROS»']);
    // 3. armar_borrador con el id de un capítulo del presupuesto (creado por la app): al aplicar lo renombra, no crea otro
    const ab = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'capitulo', id: 'capMob', nombre: 'Muebles' }] });
    assert.equal(ab.rechazadas.length, 0, JSON.stringify(ab.rechazadas));
    const sa = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo' });
    const ap = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: sa.origen });
    assert.deepEqual(ap.capitulos_renombrados, ['«MOBILIARIO» → «MUEBLES»']);
    assert.equal(proy.presupuesto.items[0].name, 'MUEBLES'); assert.equal(proy.presupuesto.items[0].id, 'capMob');
    assert.equal(V0(proy.presupuesto.items).filter((x) => x && x.type === 'chapter').length, 2, 'no se creó un capítulo nuevo');
});

prueba('propuesta: si el presupuesto cambió desde la propuesta, no se aplica', async () => {
    const ent = crearEntorno();
    const { conv } = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv };
    const pr = await ok(ent, 'proponer_apagar_items', { cid: 'cliDemo', pid: 'proyDemo', items: ['1'], motivo: 'prueba' });
    assert.equal((await ok(ent, 'proponer_apagar_items', { cid: 'cliDemo', pid: 'proyDemo', items: ['2'], motivo: 'ya apagado' })).propuesta, null);
    // el dueño movió ítems en la app
    ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.splice(1, 0, { type: 'item', desc: 'Nuevo a mano', cant: 1, pu: 10 });
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí' });
    assert.match((await llamar(ent, 'confirmar_propuesta', { ...C, propuesta: pr.propuesta, confirmacion: si.origen })).texto, /cambió/);
    assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[2].activo, undefined, 'nada se apagó');
});

prueba('si el Agente IA de la app está trabajando en esa conversación, Claude no escribe', async () => {
    const ent = crearEntorno();
    const { conv } = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv };
    ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.estado = { fase: 'trabajando', actualizado: ent.almacen.ahora(), conv };
    assert.match((await llamar(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'hola' })).texto, /trabajando/);
    assert.equal((await llamar(ent, 'ver_borrador', C)).error, false, 'leer sí');
    ent.almacen.avanzar(11 * 60 * 1000);   // un turno colgado más de 10 min no bloquea
    assert.equal((await llamar(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'hola' })).error, false);
});

prueba('las definiciones: nombres únicos, esquemas de objeto y anotaciones de solo lectura', async () => {
    const d = H.definiciones();
    assert.equal(new Set(d.map((x) => x.name)).size, d.length);
    d.forEach((x) => { assert.equal(x.inputSchema.type, 'object', x.name); assert.ok(x.description.length > 20, x.name); });
    assert.equal(d.find((x) => x.name === 'listar_clientes').annotations.readOnlyHint, true);
    assert.equal(d.find((x) => x.name === 'aplicar_al_presupuesto').annotations.readOnlyHint, false);
    assert.ok(!d.find((x) => x.name === 'memoria').inputSchema.properties.accion.enum.includes('borrar'));
});

prueba('skill cotizar-en-rubik: frontmatter válido y el ZIP publicado igual a la carpeta', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const dir = new URL('../../skills/cotizar-en-rubik/', import.meta.url).pathname;
    const md = readFileSync(dir + 'SKILL.md', 'utf8');
    const fm = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n/.exec(md);
    assert.ok(fm, 'frontmatter');
    assert.equal(fm[1], 'cotizar-en-rubik');
    assert.ok(/^[a-z0-9-]{1,64}$/.test(fm[1]));
    assert.ok(fm[2].length <= 1024);
    assert.ok(md.split('\n').length < 500);
    // todas las herramientas que nombra el skill existen
    const nombres = H.definiciones().map((d) => d.name);
    const citadas = [...readFileSync(dir + 'referencias/herramientas.md', 'utf8').matchAll(/\*\*`([a-z_0-9]+)`\*\*/g)].map((m) => m[1]);
    citadas.forEach((n) => assert.ok(nombres.includes(n), 'el skill nombra ' + n));
    nombres.forEach((n) => assert.ok(citadas.includes(n), 'falta documentar ' + n + ' en el skill'));
    const zip = new URL('../../public/downloads/cotizar-en-rubik.zip', import.meta.url).pathname;
    const archivos = [];
    (function rec(d, rel) { readdirSync(d).forEach((f) => { const p = d + f; if (statSync(p).isDirectory()) rec(p + '/', rel + f + '/'); else archivos.push(rel + f); }); })(dir, 'cotizar-en-rubik/');
    archivos.forEach((f) => assert.equal(execFileSync('unzip', ['-p', zip, f]).toString(), readFileSync(dir + f.slice('cotizar-en-rubik/'.length), 'utf8'), `${f}: regenerá el ZIP con npm run skill`));
});

// ------------------------------------------------------------------ imágenes (sesión 6)
prueba('prueba_imagen: devuelve texto + PNG válido con el código dibujado, sin tocar la base', async () => {
    const ent = crearEntorno();
    const antes = JSON.stringify(ent.almacen.datos);
    const r = await H.llamar(ent.almacen, 'renzo', 'prueba_imagen', {});
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(r.content.length, 2);
    assert.equal(r.content[0].type, 'text');
    assert.equal(r.content[1].type, 'image');
    assert.equal(r.content[1].mimeType, 'image/png');
    const buf = Buffer.from(r.content[1].data, 'base64');
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // CRC de cada bloque y decodificación de los píxeles
    const IMG = require('../../functions/mcp/imagen.js');
    const zlib = require('zlib');
    let p = 8, idat = [], ancho = 0, alto = 0;
    while (p < buf.length) {
        const n = buf.readUInt32BE(p), tipo = buf.toString('ascii', p + 4, p + 8), datos = buf.subarray(p + 8, p + 8 + n);
        assert.equal(buf.readUInt32BE(p + 8 + n), IMG.crc32(buf.subarray(p + 4, p + 8 + n)), 'CRC de ' + tipo);
        if (tipo === 'IHDR') { ancho = datos.readUInt32BE(0); alto = datos.readUInt32BE(4); }
        if (tipo === 'IDAT') idat.push(datos);
        p += 12 + n;
    }
    const filas = zlib.inflateSync(Buffer.concat(idat));
    assert.equal(filas.length, (ancho * 3 + 1) * alto);
    const px = (x, y) => [...filas.subarray(y * (ancho * 3 + 1) + 1 + x * 3, y * (ancho * 3 + 1) + 1 + x * 3 + 3)];
    assert.deepEqual(px(5, 5), [220, 30, 30]);          // arriba izquierda: rojo
    assert.deepEqual(px(ancho - 5, 5), [30, 170, 60]);  // arriba derecha: verde
    // el código no viaja en el texto
    assert.ok(!/\b\d{4}\b(?! caracteres)/.test(r.content[0].text.replace(/\d+×\d+|\d+ KB|\d+ caracteres/g, '')));
    // hay cifras dibujadas (píxeles oscuros en la zona del número)
    let oscuros = 0; for (let y = 110; y < 250; y++) for (let x = 140; x < 600; x++) if (px(x, y)[0] < 50) oscuros++;
    assert.ok(oscuros > 2000);
    assert.equal(JSON.stringify(ent.almacen.datos), antes);
});

prueba('prueba_imagen: peso_kb agranda la imagen y se acota; entrada inválida se rechaza', async () => {
    const ent = crearEntorno();
    const chica = await H.llamar(ent.almacen, 'renzo', 'prueba_imagen', {});
    const grande = await H.llamar(ent.almacen, 'renzo', 'prueba_imagen', { peso_kb: 100 });
    const kb = (r) => Buffer.from(r.content[1].data, 'base64').length / 1024;
    assert.ok(kb(chica) < 10, 'chica: ' + kb(chica));
    assert.ok(kb(grande) > 95 && kb(grande) < 110, 'grande: ' + kb(grande));
    const tope = await H.llamar(ent.almacen, 'renzo', 'prueba_imagen', { peso_kb: 1e6 });
    assert.ok(kb(tope) < 410);
    const mala = await H.llamar(ent.almacen, 'renzo', 'prueba_imagen', { peso_kb: 'mucho' });
    assert.ok(mala.isError);
    // las demás herramientas siguen devolviendo un solo bloque de texto
    const otra = await H.llamar(ent.almacen, 'renzo', 'listar_clientes', {});
    assert.equal(otra.content.length, 1);
    assert.equal(otra.content[0].type, 'text');
});

// ------------------------------------------------------------------ requerimientos (sesión 6, entrega 4)
const REQ = require('../../functions/requerimientos/api.js');
// Reloj falso para las esperas del conector (PDF generando páginas, renders): ninguna prueba espera de verdad
{ let t0 = 1762900000000; require('../../functions/mcp/requerimientos.js').configurarEspera({ ahora: () => t0, dormir: async (ms) => { t0 += ms; } }); }
const JPGr = (n = 10) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7)]);
const MED = { formato: 'rubik/1', archivo: 'stand.fbx', unidad: 'm', resumen: '1 pieza', piezas: [
    { item: 'Mostrador demo', pieza: 'Tapa', material: 'MDF_18', cant: 1, largo: 1.8, ancho: 0.6, espesor: 0.018, tipo: 'plancha', area_m2: 2.2536, area_cara_m2: 1.08, perimetro_ml: 4.8, volumen_m3: 0.01944, acabados: [] }] };
async function requerimientoDemo(ent, extra = {}) {
    // la app (requerimientoApi) sí escribe en requerimientos/: mismo almacén, con su permiso de Storage
    const app = Object.assign({}, ent.almacen, {
        subirArchivo: async (r, buf, mime) => { assert.match(r, /^requerimientos\//); ent.almacen.archivos.set(r, { buf: Buffer.from(buf), mime }); },
        borrarArchivo: async (r) => { ent.almacen.archivos.delete(r); },
    });
    const api = (b) => REQ.atender(app, b, 'renzo').then((r) => { assert.equal(r.status, 200, JSON.stringify(r.cuerpo)); return r.cuerpo; });
    const { id } = await api({ accion: 'crear', cliente: { cid: 'cliDemo' }, descripcion: 'Mostrador de 1,80 m de largo en MDF blanco, con logo' });
    const anot = [{ tipo: 'cota', n: 1, valor: '1,80 m', de: [10, 10], a: [500, 10] }];
    const foto = await api({ accion: 'adjuntar', id, tipo: 'imagen', nombre: 'mostrador.jpg', datos: JPGr(500).toString('base64'), anotada: JPGr(400).toString('base64'), anotaciones: anot, ancho: 800, alto: 600, para_claude: JPGr(extra.kbClaude ? extra.kbClaude * 1024 : 50).toString('base64'), anotada_claude: JPGr(extra.kbClaude ? extra.kbClaude * 1024 : 40).toString('base64') });
    const pdf = await api({ accion: 'adjuntar', id, tipo: 'pdf', nombre: 'plano.pdf', datos: Buffer.from('%PDF-1.4 inventado').toString('base64') });
    const t3d = await api({ accion: 'adjuntar', id, tipo: '3d', nombre: 'stand.fbx', medicion: MED, tamano_m: [1.8, 0.9, 0.6], vistas: [{ nombre: 'isométrica', datos: JPGr(extra.kbClaude ? extra.kbClaude * 1024 : 30).toString('base64') }] });
    const otro = await api({ accion: 'adjuntar', id, tipo: 'otro', nombre: 'planta.dwg', datos: Buffer.from('AC1032').toString('base64') });
    return { id, foto: foto.adj, pdf: pdf.adj, t3d: t3d.adj, otro: otro.adj };
}
const contenido = (r) => ({ datos: JSON.parse(r.content[0].text), bloques: r.content.slice(1) });

prueba('requerimientos: listar pendientes y leer con imágenes (foto anotada y vista del 3D)', async () => {
    const ent = crearEntorno();
    const q = await requerimientoDemo(ent);
    const l = await ok(ent, 'listar_requerimientos', {});
    assert.equal(l.requerimientos.length, 1);
    assert.deepEqual(l.requerimientos[0].adjuntos, { imagen: 1, pdf: 1, '3d': 1, otro: 1 });
    assert.equal((await ok(ent, 'listar_requerimientos', { texto: 'MOSTRADOR' })).requerimientos.length, 1);
    assert.equal((await ok(ent, 'listar_requerimientos', { texto: 'trofeo' })).requerimientos.length, 0);
    assert.equal((await ok(ent, 'listar_requerimientos', { estado: 'cotizado' })).requerimientos.length, 0);
    const r = await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id });
    assert.ok(!r.isError, JSON.stringify(r));
    const { datos, bloques } = contenido(r);
    assert.equal(datos.descripcion, 'Mostrador de 1,80 m de largo en MDF blanco, con logo');
    assert.equal(datos.adjuntos.length, 4);
    assert.deepEqual(datos.adjuntos[0].anotaciones[0].valor, '1,80 m');
    const imgs = bloques.filter((b) => b.type === 'image');
    assert.equal(imgs.length, 2);
    // la foto que se muestra es la copia anotada "para Claude"
    assert.equal(Buffer.from(imgs[0].data, 'base64').length, JPGr(40).length);
    assert.match(bloques[0].text, /foto anotada/);
    assert.match(bloques[2].text, /vista isométrica del 3D/);
    assert.equal(datos.imagenes.siguiente_desde, undefined);
    const sin = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id, sin_imagenes: true }));
    assert.equal(sin.bloques.length, 0);
    assert.ok((await llamar(ent, 'leer_requerimiento', { id: 'noExiste' })).error);
    assert.ok((await llamar(ent, 'leer_requerimiento', { id: '../x' })).error);
});

prueba('requerimientos: leer pagina las imágenes con un tope de ~300 KB por respuesta', async () => {
    const ent = crearEntorno();
    const q = await requerimientoDemo(ent, { kbClaude: 150 });
    const a = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id }));
    assert.equal(a.bloques.filter((b) => b.type === 'image').length, 1);
    assert.equal(a.datos.imagenes.siguiente_desde, 1);
    const b = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id, desde: 1 }));
    assert.equal(b.bloques.filter((x) => x.type === 'image').length, 1);
    assert.equal(b.datos.imagenes.siguiente_desde, undefined);
});

prueba('requerimientos: asignar pide confirmación, copia los adjuntos al proyecto y sirven como origen', async () => {
    const ent = crearEntorno();
    const q = await requerimientoDemo(ent);
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyOtro', titulo: 'Mostrador del requerimiento' });
    const C = { cid: 'cliDemo', pid: 'proyOtro', conv: ab.conv };
    assert.match((await llamar(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: 'dueño:-Kinventado' })).texto, /no hay un mensaje del dueño/);
    assert.match((await llamar(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: 'sí' })).texto, /confirmacion/);
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'cotizá el requerimiento del mostrador' });
    const r = await ok(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: m.origen });
    assert.ok(r.ok);
    assert.equal(r.descripcion_origen, undefined);
    // la descripción queda como contexto (aviso), no como mensaje del dueño
    const msgs = Object.values(ent.almacen.datos.proyectos.cliDemo.proyOtro.agente.conversaciones[ab.conv].conversacion.mensajes);
    assert.ok(msgs.some((x) => x.rol === 'aviso' && /Mostrador de 1,80 m/.test(x.texto)));
    assert.ok(!msgs.some((x) => x.rol === 'dueno' && /Mostrador de 1,80 m/.test(x.texto)));
    assert.deepEqual(Object.keys(r.adjuntos).sort(), [q.foto, q.pdf, q.t3d].sort());
    assert.ok(r.sin_copiar.archivos.includes('planta.dwg'));
    const raiz = ent.almacen.datos.proyectos.cliDemo.proyOtro.agente;
    const fotoP = raiz.adjuntos[r.adjuntos[q.foto].adjunto];
    assert.equal(fotoP.tipo, 'imagen'); assert.equal(fotoP.anotaciones[0].valor, '1,80 m');
    assert.match(fotoP.ruta, /^agente\/cliDemo\/proyOtro\//);
    assert.ok(ent.almacen.archivos.has(fotoP.ruta) && ent.almacen.archivos.has(fotoP.anotada_ruta));
    const d3 = raiz.adjuntos[r.adjuntos[q.t3d].adjunto];
    assert.ok(ent.almacen.archivos.has(d3.medicion_ruta) && ent.almacen.archivos.has(d3.vistas_rutas[0]));
    const msg = raiz.conversaciones && Object.values(raiz.conversaciones)[0];
    const req = ent.almacen.datos.requerimientos[q.id];
    assert.equal(req.estado, 'asignado'); assert.equal(req.pid, 'proyOtro'); assert.equal(req.conv, ab.conv);
    // medicion_3d lee el 3D copiado
    const med = await ok(ent, 'medicion_3d', { ...C, adjunto: r.adjuntos[q.t3d].adjunto });
    assert.ok(JSON.stringify(med).includes('Tapa'));
    // la cota dibujada en la foto vale como origen dueño:<adjunto>; la descripción, como dueño:<mensaje>
    const b = await ok(ent, 'armar_borrador', { ...C, operaciones: [
        { op: 'capitulo', nombre: 'Mostrador' },
        { op: 'item', capitulo: 'Mostrador', desc: 'Mostrador', und: 'pza', cant: 1, cant_origen: m.origen, caracteristicas: [{ texto: 'Mostrador en MDF blanco' }] },
        { op: 'fila', item: 'Mostrador', tipo: 'mat', d: 'MDF 18', clave: 'MDF_18', q: 1.8, origen_q: `dueño:${r.adjuntos[q.foto].adjunto}` },
    ] });
    assert.equal(b.rechazadas.length, 0, JSON.stringify(b.rechazadas));
    // repetir (también desde otra cotización del mismo proyecto): no copia de nuevo; otro proyecto: no
    const r2 = await ok(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: m.origen });
    assert.ok(r2.ya_asignado);
    const abB = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyOtro', titulo: 'otra del mismo proyecto' });
    const mB = await ok(ent, 'registrar_mensaje_del_dueno', { cid: 'cliDemo', pid: 'proyOtro', conv: abB.conv, texto: 'asignalo' });
    const r3 = await ok(ent, 'asignar_requerimiento', { cid: 'cliDemo', pid: 'proyOtro', conv: abB.conv, id: q.id, confirmacion: mB.origen });
    assert.ok(r3.ya_asignado && r3.aviso);
    assert.equal(Object.keys(raiz.adjuntos).length, 3);
    // el conector nunca escribe en la carpeta de los requerimientos
    await assert.rejects(ent.almacen.subirArchivo(`requerimientos/${q.id}/x/y.jpg`, JPGr(), 'image/jpeg'), /fuera/);
    const ab2 = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', titulo: 'otra' });
    const m2 = await ok(ent, 'registrar_mensaje_del_dueno', { cid: 'cliDemo', pid: 'proyDemo', conv: ab2.conv, texto: 'asignalo acá' });
    assert.match((await llamar(ent, 'asignar_requerimiento', { cid: 'cliDemo', pid: 'proyDemo', conv: ab2.conv, id: q.id, confirmacion: m2.origen })).texto, /ya está asignado a otro proyecto/);
    // marcar cotizado
    const m3 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'listo, quedó' });
    await ok(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: m3.origen, cotizado: true });
    assert.equal(ent.almacen.datos.requerimientos[q.id].estado, 'cotizado');
    assert.equal((await ok(ent, 'listar_requerimientos', { estado: 'cotizado' })).requerimientos.length, 1);
});

prueba('requerimientos: descartado no se asigna; el conector no toca otras carpetas de Storage', async () => {
    const ent = crearEntorno();
    const q = await requerimientoDemo(ent);
    await REQ.atender(ent.almacen, { accion: 'descartar', id: q.id }, 'renzo');
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyOtro', titulo: 'x' });
    const C = { cid: 'cliDemo', pid: 'proyOtro', conv: ab.conv };
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'cotizalo' });
    assert.match((await llamar(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: m.origen })).texto, /descartado/);
    // una confirmación copiada de otra versión no vale
    ent.almacen.datos.proyectos.cliDemo.proyOtro.agente.conversaciones[ab.conv].conversacion.mensajes[m.id].copiado_de = 'otra';
    await REQ.atender(ent.almacen, { accion: 'reabrir', id: q.id }, 'renzo');
    assert.match((await llamar(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: m.origen })).texto, /otra versión/);
    await assert.rejects(ent.almacen.subirArchivo('compras/x/y.jpg', JPGr(), 'image/jpeg'), /fuera/);
});

// ------------------------------------------------------------------ render con Gemini SIMULADO (sesión 6, entrega 5): no gasta plata
// El conector encola en /render_cola y espera; renderTurno (functions/render) procesa. Acá la cola se procesa en el "dormir".
const REN = require('../../functions/render/gemini.js');
const RT = require('../../functions/render/index.js');
const REQMCP = require('../../functions/mcp/requerimientos.js');
const IMGp = require('../../functions/mcp/imagen.js');
function geminiFalso({ modelos = ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-2.5-flash'], respuesta } = {}) {
    const pedidos = [];
    const fetchF = async (url, op = {}) => {
        pedidos.push({ url, op, cuerpo: op.body ? JSON.parse(op.body) : null });
        assert.equal(op.headers['x-goog-api-key'], 'clave-falsa');
        if (/\/models\?/.test(url)) return { ok: true, status: 200, json: async () => ({ models: modelos.map((m) => ({ name: 'models/' + m })) }) };
        if (respuesta) return respuesta();
        const png = IMGp.imagenDePrueba(0).buffer.toString('base64');
        return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [
            { inlineData: { mimeType: 'image/png', data: 'AAAA' }, thought: true },
            { text: 'Listo.' }, { inlineData: { mimeType: 'image/png', data: png } }] }, finishReason: 'STOP' }] }) };
    };
    REN.configurar({ clave: () => 'clave-falsa', fetch: fetchF, log: () => {} });
    return pedidos;
}
/** renderTurno simulado: procesa la cola con su propio permiso de Storage (solo renders). */
function renderTurnoFalso(ent, { procesa = true } = {}) {
    const alRT = Object.assign({}, ent.almacen, {
        subirArchivo: async (r, buf, mime) => { assert.ok(RT.ARCHIVOS.some((re) => re.test(r)), 'renderTurno escribe fuera de renders: ' + r); ent.almacen.archivos.set(r, { buf: Buffer.from(buf), mime }); },
    });
    const correr = async () => {
        const cola = ent.almacen.datos.render_cola || {};
        for (const k of Object.keys(cola)) { const p = cola[k]; delete cola[k]; await RT.procesar({ almacen: alRT, esHub: async (u) => u === 'renzo', gemini: REN }, p); }
    };
    let t = 1762900000000;
    REQMCP.configurarEspera({ ms: 40000, cada: 2500, ahora: () => t, dormir: async (ms) => { t += ms; if (procesa) await correr(); } });
    return { correr };
}
async function asignado(ent) {
    const q = await requerimientoDemo(ent);
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', titulo: 'Mostrador' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv: ab.conv };
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'cotizalo' });
    await ok(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: m.origen });
    return { q, C };
}

prueba('generar_render: encola para renderTurno, modelo fijo, fotos originales, reglas sin cotas; devuelve la imagen chica', async () => {
    const ent = crearEntorno();
    const pedidos = geminiFalso();
    renderTurnoFalso(ent);
    const q = await requerimientoDemo(ent);
    const r = await H.llamar(ent.almacen, 'renzo', 'generar_render', { id: q.id, prompt: 'Mostrador de MDF blanco con logo retroiluminado, en la misma esquina de la foto' });
    assert.ok(!r.isError, JSON.stringify(r));
    const d = JSON.parse(r.content[0].text);
    assert.equal(d.estado, 'listo'); assert.equal(d.modelo, 'gemini-nano-banana-2.1'); assert.equal(d.aspecto, '4:3'); assert.equal(d.tamano, '1K');
    assert.equal(r.content[1].type, 'image'); assert.equal(r.content[1].mimeType, 'image/jpeg');
    assert.ok(Buffer.from(r.content[1].data, 'base64').length <= 100 * 1024);
    const gen = pedidos.find((p) => /:generateContent$/.test(p.url));
    assert.match(gen.url, /models\/gemini-nano-banana-2\.1:generateContent$/);
    assert.deepEqual(gen.cuerpo.generationConfig.imageConfig, { aspectRatio: '4:3', imageSize: '1K' });
    const partes = gen.cuerpo.contents[0].parts;
    assert.equal(Buffer.from(partes[0].inlineData.data, 'base64').length, JPGr(500).length);   // la foto ORIGINAL, sin cotas
    assert.match(partes[partes.length - 1].text, /NO dibujes cotas/);
    const ren = ent.almacen.datos.requerimientos[q.id].renders[d.render];
    assert.equal(ren.estado, 'listo'); assert.equal(ren.costo_usd_aprox, 0.034);
    assert.ok(ent.almacen.archivos.has(ren.ruta) && ent.almacen.archivos.has(ren.claude_ruta));
    assert.equal(Object.keys(ent.almacen.datos.render_cola || {}).length, 0);
    // corregir con base_render y calidad alta → modelo Pro, el render anterior va primero
    const d2 = JSON.parse((await H.llamar(ent.almacen, 'renzo', 'generar_render', { id: q.id, prompt: 'Igual, pero el logo en rojo', base_render: d.render, calidad: 'alta', tamano: '2K' })).content[0].text);
    assert.equal(d2.modelo, 'gemini-3-pro-image'); assert.equal(d2.referencias[0], 'render:' + d.render);
    assert.equal(pedidos.filter((p) => /\/models\?/.test(p.url)).length, 1);   // ListModels con caché
    // el conector no puede escribir renders ni la cola de otro lado
    await assert.rejects(ent.almacen.subirArchivo(`requerimientos/${q.id}/renders/x.jpg`, JPGr(), 'image/jpeg'), /fuera/);
});

prueba('generar_render: si tarda más de ~40 s devuelve el id; ver_render lo trae cuando termina', async () => {
    const ent = crearEntorno();
    geminiFalso();
    const rt = renderTurnoFalso(ent, { procesa: false });
    const q = await requerimientoDemo(ent);
    const d = await ok(ent, 'generar_render', { id: q.id, prompt: 'Mostrador blanco en la esquina' });
    assert.equal(d.estado, 'en_proceso'); assert.ok(d.render);
    assert.match((await llamar(ent, 'generar_render', { id: q.id, prompt: 'Otro mostrador blanco' })).texto, /ya hay un render generándose/);
    assert.equal((await ok(ent, 'ver_render', { id: q.id, render: d.render })).estado, 'en_proceso');
    await rt.correr();
    const r = await H.llamar(ent.almacen, 'renzo', 'ver_render', { id: q.id, render: d.render });
    assert.equal(JSON.parse(r.content[0].text).estado, 'listo'); assert.equal(r.content[1].type, 'image');
    const lista = await ok(ent, 'ver_render', { id: q.id });
    assert.equal(lista.renders.length, 1); assert.equal(lista.renders[0].estado, 'listo');
    // un render que se cortó (renderTurno murió): ver_render lo dice y no bloquea uno nuevo
    const d3 = await ok(ent, 'generar_render', { id: q.id, prompt: 'Tercer mostrador blanco' });
    assert.equal(d3.estado, 'en_proceso');
    await ok(ent, 'ver_render', { id: q.id, render: d3.render });
    ent.almacen.datos.requerimientos[q.id].renders[d3.render].fecha -= 7 * 60000;
    assert.match((await llamar(ent, 'ver_render', { id: q.id, render: d3.render })).texto, /se cortó/);
    assert.equal((await ok(ent, 'generar_render', { id: q.id, prompt: 'Cuarto mostrador blanco' })).estado, 'en_proceso');
});

prueba('renderTurno: sin el modelo da error claro y NO usa otro; 429, bloqueo y uid ajeno quedan como error', async () => {
    const ent = crearEntorno();
    const pedidos = geminiFalso({ modelos: ['gemini-2.5-flash-image', 'gemini-3.1-flash-image'] });
    renderTurnoFalso(ent);
    const q = await requerimientoDemo(ent);
    const r = await llamar(ent, 'generar_render', { id: q.id, prompt: 'Mostrador blanco en la esquina' });
    assert.ok(r.error); assert.match(r.texto, /no tiene acceso al modelo gemini-nano-banana-2\.1/);
    assert.equal(pedidos.filter((p) => /generateContent/.test(p.url)).length, 0);
    geminiFalso({ respuesta: async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'Your prepayment credits are depleted' } }) }) });
    assert.match((await llamar(ent, 'generar_render', { id: q.id, prompt: 'Mostrador blanco en la esquina' })).texto, /cuota o créditos/);
    geminiFalso({ respuesta: async () => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'No puedo.' }] }, finishReason: 'IMAGE_SAFETY' }] }) }) });
    assert.match((await llamar(ent, 'generar_render', { id: q.id, prompt: 'Mostrador blanco en la esquina' })).texto, /IMAGE_SAFETY/);
    // un pedido de alguien fuera de la lista blanca no se procesa
    geminiFalso();
    const rid = 'Rajeno';
    await ent.almacen.escribir(`requerimientos/${q.id}/renders/${rid}`, { estado: 'en_proceso', fecha: 1 });
    const fin = await RT.procesar({ almacen: ent.almacen, esHub: async () => false, gemini: REN }, { req: q.id, rid, uid: 'intruso', prompt: 'x', referencias: [] });
    assert.equal(fin.fin, 'sin_acceso'); assert.equal(ent.almacen.datos.requerimientos[q.id].renders[rid].estado, 'error');
    assert.match((await llamar(ent, 'generar_render', { id: q.id, prompt: 'corto' })).texto, /muy corto/);
    assert.match((await llamar(ent, 'generar_render', { id: q.id, prompt: 'Mostrador blanco', referencias: [q.pdf] })).texto, /no es una foto/);
});

prueba('aprobar_render: con la aprobación del dueño posterior, pasa a item.img (con respaldo) y la anterior queda en cortes', async () => {
    const ent = crearEntorno();
    geminiFalso();
    renderTurnoFalso(ent);
    const { q, C } = await asignado(ent);
    const g = JSON.parse((await H.llamar(ent.almacen, 'renzo', 'generar_render', { id: q.id, prompt: 'Mostrador de MDF blanco' })).content[0].text);
    const viejo = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'algo de antes' });
    ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.conversaciones[C.conv].conversacion.mensajes[viejo.id].fecha = 1;   // anterior al render
    assert.match((await llamar(ent, 'aprobar_render', { ...C, id: q.id, render: g.render, item: 'itExistente', confirmacion: viejo.origen })).texto, /posterior al render/);
    ent.almacen.datos.requerimientos[q.id].renders[g.render].fecha = 2;   // reloj simulado del conector vs. el del almacén
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'me gusta, usalo' });
    assert.match((await llamar(ent, 'aprobar_render', { ...C, id: q.id, render: g.render, item: '0', confirmacion: si.origen })).texto, /no hay un ítem/);
    ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[1].img = 'https://vieja.example/img.jpg';
    const a = await ok(ent, 'aprobar_render', { ...C, id: q.id, render: g.render, item: 'itExistente', confirmacion: si.origen });
    const it = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[1];
    assert.match(it.img, /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/.+\/o\/presupuesto%2Frender_req_proyDemo_.+\.jpg\?alt=media&token=/);
    assert.deepEqual(it.cortes, ['https://vieja.example/img.jpg']);
    assert.equal(it.render_req.render, g.render);
    assert.ok(a.respaldo);
    assert.equal(ent.almacen.datos.requerimientos[q.id].matriz, g.render);
    assert.ok((await ok(ent, 'aprobar_render', { ...C, id: q.id, render: g.render, item: 'itExistente', confirmacion: si.origen })).ya_aprobado);
    const q2 = await requerimientoDemo(ent);
    const g2 = JSON.parse((await H.llamar(ent.almacen, 'renzo', 'generar_render', { id: q2.id, prompt: 'Otro mostrador blanco' })).content[0].text);
    const si2 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'sí' });
    assert.match((await llamar(ent, 'aprobar_render', { ...C, id: q2.id, render: g2.render, item: 'itExistente', confirmacion: si2.origen })).texto, /no está asignado a este proyecto/);
});

// ------------------------------------------------------------------ PDF de los requerimientos: páginas como imágenes (functions/pdf)
const PDFQ = require('../../functions/pdf/index.js');
const PDFR = require('../../functions/pdf/paginas.js');
const PLANO = (await import('node:fs')).readFileSync(new URL('./plano-demo.pdf', import.meta.url));
/** pdfPaginas simulado con el render REAL (pdfjs + canvas): procesa la cola con su propio permiso de Storage. */
function pdfPaginasReal(ent) {
    const alP = Object.assign({}, ent.almacen, {
        subirArchivo: async (r, buf, mime) => { assert.ok(PDFQ.ARCHIVOS.some((re) => re.test(r)), 'pdfPaginas escribe fuera de sus páginas: ' + r); ent.almacen.archivos.set(r, { buf: Buffer.from(buf), mime }); },
    });
    const correr = async () => {
        const cola = ent.almacen.datos.pdf_cola || {};
        const res = [];
        for (const k of Object.keys(cola)) { const p = cola[k]; delete cola[k]; res.push(await PDFQ.procesar({ almacen: alP, renderizar: PDFR.renderizar }, p)); }
        return res;
    };
    let t = 1762900000000;
    REQMCP.configurarEspera({ ms: 40000, cada: 2500, ahora: () => t, dormir: async (ms) => { t += ms; await correr(); } });
    return { correr, avanzar: (ms) => { t += ms; } };
}
async function reqConPlano(ent) {
    const app = Object.assign({}, ent.almacen, {
        subirArchivo: async (r, buf, mime) => { ent.almacen.archivos.set(r, { buf: Buffer.from(buf), mime }); },
        borrarArchivo: async (r) => { ent.almacen.archivos.delete(r); },
    });
    const api = (b) => REQ.atender(app, b, 'renzo').then((r) => { assert.equal(r.status, 200, JSON.stringify(r.cuerpo)); return r.cuerpo; });
    const { id } = await api({ accion: 'crear', cliente: { cid: 'cliDemo' }, descripcion: 'Vallas publicitarias para cancha (demo)' });
    const pdf = await api({ accion: 'adjuntar', id, tipo: 'pdf', nombre: 'plano-demo.pdf', datos: PLANO.toString('base64') });
    return { id, pdf: pdf.adj, api };
}

prueba('PDF: al adjuntarlo se encola; pdfPaginas (render real) deja las páginas a ~2000 px y el texto', async () => {
    const ent = crearEntorno();
    const pp = pdfPaginasReal(ent);
    const q = await reqConPlano(ent);
    const meta = () => ent.almacen.datos.requerimientos[q.id].adjuntos[q.pdf];
    assert.equal(meta().paginas_estado, 'procesando');
    assert.equal(Object.keys(ent.almacen.datos.pdf_cola || {}).length, 1);
    const [r] = await pp.correr();
    assert.equal(r.fin, 'listo', JSON.stringify(r));
    const m = meta();
    assert.equal(m.paginas_estado, 'listo');
    assert.equal(m.paginas_total, 3);
    assert.equal(m.paginas_rutas.length, 3);
    assert.match(m.paginas_px, /^2000×/);
    assert.match(m.paginas_texto[0], /6,00 m/);
    const pg = ent.almacen.archivos.get(m.paginas_claude_rutas[0]);
    assert.equal(pg.buf[0], 0xff); assert.ok(pg.buf.length <= PDFR.TOPE_CLAUDE);
    // un segundo pedido del mismo PDF no lo vuelve a procesar
    ent.almacen.datos.pdf_cola = { x: { req: q.id, adj: q.pdf } };
    assert.equal((await pp.correr())[0].fin, 'ya_procesado');
    // quitar el adjunto borra también las páginas
    await q.api({ accion: 'quitar', id: q.id, adj: q.pdf });
    assert.ok(!ent.almacen.archivos.has(m.paginas_rutas[0]) && !ent.almacen.archivos.has(m.paginas_claude_rutas[0]));
});

prueba('PDF: leer_requerimiento muestra las páginas como imágenes ("página N de …") con el texto, y pagina con siguiente_desde', async () => {
    const ent = crearEntorno();
    const pp = pdfPaginasReal(ent);
    const q = await reqConPlano(ent);
    await pp.correr();
    const r = await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id });
    assert.ok(!r.isError, JSON.stringify(r));
    const { datos, bloques } = contenido(r);
    const a = datos.adjuntos[0];
    assert.equal(a.paginas.total, 3);
    assert.equal(a.paginas.texto.length, 3);
    assert.match(a.paginas.texto[1].texto, /PLANO 2/);
    const imgs = bloques.filter((b) => b.type === 'image');
    assert.ok(imgs.length >= 1);
    assert.match(bloques[0].text, /página 1 de 3 de plano-demo\.pdf/);
    const total = datos.imagenes.total;
    assert.equal(total, 3);
    // todas las páginas se pueden leer siguiendo siguiente_desde
    let vistas = imgs.length, desde = datos.imagenes.siguiente_desde;
    while (desde !== undefined) {
        const c = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id, desde }));
        vistas += c.bloques.filter((b) => b.type === 'image').length;
        desde = c.datos.imagenes.siguiente_desde;
    }
    assert.equal(vistas, 3);
    // la descripción de la herramienta ya no dice que los PDF no se ven
    const def = H.HERRAMIENTAS.find((h) => h.def.name === 'leer_requerimiento').def;
    assert.doesNotMatch(def.description, /no se ven por acá/);
});

prueba('PDF viejo (sin páginas): la primera lectura lo encola y, si termina en la espera, ya devuelve las páginas', async () => {
    const ent = crearEntorno();
    const pp = pdfPaginasReal(ent);
    const q = await reqConPlano(ent);
    // como un PDF cargado antes del cambio: sin estado de páginas y sin pedido en la cola
    const m = ent.almacen.datos.requerimientos[q.id].adjuntos[q.pdf];
    delete m.paginas_estado; delete m.paginas_pedido; delete ent.almacen.datos.pdf_cola;
    const r = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id }));
    assert.equal(r.datos.adjuntos[0].paginas.total, 3);
    assert.ok(r.bloques.some((b) => b.type === 'image'));
    // un pedido colgado (más de 12 min "procesando") se vuelve a encolar; uno reciente no
    assert.equal(PDFQ.necesitaPaginas({ tipo: 'pdf', paginas_estado: 'procesando', paginas_pedido: 0 }, PDFQ.CORTADO_MS + 1), true);
    assert.equal(PDFQ.necesitaPaginas({ tipo: 'pdf', paginas_estado: 'procesando', paginas_pedido: 100 }, 200), false);
    assert.equal(PDFQ.necesitaPaginas({ tipo: 'imagen' }, 0), false);
});

prueba('PDF dañado: queda en error con el motivo y leer_requerimiento lo dice (no se queda esperando)', async () => {
    const ent = crearEntorno();
    pdfPaginasReal(ent);
    const q = await requerimientoDemo(ent);   // su PDF es "%PDF-1.4 inventado"
    const r = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id }));
    const p = r.datos.adjuntos.find((a) => a.tipo === 'pdf');
    assert.equal(p.paginas.estado, 'error');
    assert.match(p.paginas.motivo, /dañado|no se pudieron/);
});

prueba('PDF: asignar_requerimiento copia las páginas al proyecto y leer muestra cómo citarlas', async () => {
    const ent = crearEntorno();
    const pp = pdfPaginasReal(ent);
    const q = await reqConPlano(ent);
    await pp.correr();
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', titulo: 'Vallas' });
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv: ab.conv };
    const msg = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'cotizá las vallas' });
    const r = await ok(ent, 'asignar_requerimiento', { ...C, id: q.id, confirmacion: msg.origen });
    const nuevo = r.adjuntos[q.pdf].adjunto;
    const metaP = ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.adjuntos[nuevo];
    assert.equal(metaP.paginas_rutas.length, 3);
    assert.equal(metaP.paginas_total, 3);
    assert.match(metaP.paginas_texto[0], /6,00 m/);
    metaP.paginas_rutas.forEach((x) => { assert.match(x, new RegExp(`^agente/cliDemo/proyDemo/${nuevo}/pagina-\\d\\.jpg$`)); assert.ok(ent.almacen.archivos.has(x)); });
    const l = contenido(await H.llamar(ent.almacen, 'renzo', 'leer_requerimiento', { id: q.id }));
    assert.match(l.bloques[0].text, new RegExp(`cita: cota_plano:${nuevo} p\\.1`));
    assert.match(l.datos.adjuntos[0].cita, new RegExp(`cota_plano:${nuevo}`));
});

// ------------------------------------------------------------------ operar proyectos: licitaciones (docs/sesiones/08-operaciones-kay.md)
prueba('licitaciones por el conector: listar buscando al trabajador y modificar_licitacion con registrado_por e idempotencia', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    D.personal = { wPollo: { nombre: 'Pollo Demo', solicitudes: { LP: { worker_id: 'wPollo', estado: 'aprobado', precio_final: 2548.5 } } } };
    D.proyectos.cliDemo.proyDemo.licitaciones = { LP: { worker_id: 'wPollo', worker_name: 'Pollo Demo', estado: 'aprobado', precio_propuesto: 2548.5, precio_final: 2548.5, tareas: {} } };
    const l = await ok(ent, 'listar_licitaciones', { texto: 'pollo' });
    assert.equal(l.licitaciones.length, 1); assert.equal(l.licitaciones[0].contrato, 2548.5);
    const def = H.definiciones().find((d) => d.name === 'modificar_licitacion');
    assert.equal(def.annotations.readOnlyHint, false);
    assert.ok((await llamar(ent, 'modificar_licitacion', { cid: 'cliDemo', pid: 'proyDemo', lid: 'LP', operacion: 'cambiar_monto', monto: 3000, idempotencia: 'wamid.x1' })).error, 'sin registrado_por no');
    const args = { cid: 'cliDemo', pid: 'proyDemo', lid: 'LP', operacion: 'cambiar_monto', monto: 3000, motivo: 'acordado', idempotencia: 'wamid.x1', registrado_por: { rol: 'dueño', nombre: 'Renzo' } };
    const r = await ok(ent, 'modificar_licitacion', args);
    assert.equal(r.licitacion.contrato, 3000);
    assert.equal(D.proyectos.cliDemo.proyDemo.licitaciones.LP.precio_final, 3000);
    assert.equal(D.personal.wPollo.solicitudes.LP.precio_final, 3000);
    const h = Object.values(D.proyectos.cliDemo.proyDemo.historial_operaciones);
    assert.equal(h[0].por.via, 'claude'); assert.equal(h[0].antes.precio_final, 2548.5);
    assert.equal((await ok(ent, 'modificar_licitacion', args)).repetida, true);
    assert.equal(Object.keys(D.proyectos.cliDemo.proyDemo.historial_operaciones).length, 1);
});

prueba('rendición y liquidación por el conector: vista previa → confirmar con firma, nro sin duplicar, pasar pago a rendición', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    D.personal = { wPollo: { nombre: 'Pollo Demo' } };
    D.proyectos.cliDemo.proyDemo.licitaciones = { LP: { worker_id: 'wPollo', worker_name: 'Pollo Demo', estado: 'aprobado', precio_final: 3000, precio_propuesto: 3000,
        pagos: { p1: { monto: 1000, tipo: 'adelanto', nro: '470307884', fecha: '2026-12-09' }, p2: { monto: 148, fecha: '2026-12-12' } } } };
    const RP = { rol: 'dueño', nombre: 'Renzo' };
    const B = { worker_id: 'wPollo', cid: 'cliDemo', pid: 'proyDemo' };
    const v = await ok(ent, 'registrar_fondo_rendicion', { ...B, tipo: 'entrega', monto: 800, nro: '476338470', medio: 'qr', idempotencia: 'wamid.f1', registrado_por: RP });
    assert.ok(v.vista_previa && v.firma); assert.equal(D.caja_chica, undefined, 'la vista previa no escribe');
    assert.ok((await llamar(ent, 'registrar_fondo_rendicion', { ...B, tipo: 'entrega', monto: 800, nro: '476338470', medio: 'qr', confirmar: true, firma: v.firma, idempotencia: 'wamid.f1', registrado_por: RP })).error, 'sin confirmacion no');
    await ok(ent, 'registrar_fondo_rendicion', { ...B, tipo: 'entrega', monto: 800, nro: '476338470', medio: 'qr', confirmar: true, firma: v.firma, confirmacion: 'sí', idempotencia: 'wamid.f1', registrado_por: RP });
    const rep = await ok(ent, 'registrar_fondo_rendicion', { ...B, tipo: 'entrega', monto: 800, nro: '476338470', idempotencia: 'wamid.f2', registrado_por: RP });
    assert.match(JSON.stringify(rep), /ya est/i, 'mismo nro: avisa que ya está');
    const g = await ok(ent, 'registrar_gasto_rendicion', { ...B, monto: 652, concepto: 'Pintura y madera', idempotencia: 'wamid.g1', registrado_por: RP });
    await ok(ent, 'registrar_gasto_rendicion', { ...B, monto: 652, concepto: 'Pintura y madera', confirmar: true, firma: g.firma, confirmacion: 'sí', idempotencia: 'wamid.g1', registrado_por: RP });
    const vr = await ok(ent, 'ver_rendicion', B);
    assert.match(JSON.stringify(vr), /a favor de Rubik/i);
    let liq = await ok(ent, 'ver_liquidacion', B);
    assert.equal(liq.mano_de_obra.saldo, 1852); assert.equal(liq.rendicion.saldo, 148); assert.equal(liq.neto_a_pagar, 1704);
    const pv = await ok(ent, 'pasar_pago_a_rendicion', { cid: 'cliDemo', pid: 'proyDemo', lid: 'LP', pago: 'p2', motivo: 'era rendición', idempotencia: 'wamid.p1', registrado_por: RP });
    await ok(ent, 'pasar_pago_a_rendicion', { cid: 'cliDemo', pid: 'proyDemo', lid: 'LP', pago: 'p2', motivo: 'era rendición', confirmar: true, firma: pv.firma, confirmacion: 'sí, pasalo', idempotencia: 'wamid.p1', registrado_por: RP });
    liq = await ok(ent, 'ver_liquidacion', B);
    assert.equal(liq.mano_de_obra.saldo, 2000); assert.equal(liq.rendicion.saldo, 296); assert.equal(liq.neto_a_pagar, 1704, 'el neto no cambia');
    assert.deepEqual(Object.keys(D.proyectos.cliDemo.proyDemo.licitaciones.LP.pagos), ['p1']);
    // comprobante que faltaba: se pega después
    const vr2 = await ok(ent, 'ver_rendicion', B);
    const falta = vr2.sin_comprobante.find((x) => x.tipo === 'deposito' && x.monto === 800);
    assert.ok(falta, JSON.stringify(vr2.sin_comprobante));
    const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]).toString('base64');
    await ok(ent, 'adjuntar_comprobante', { tipo: 'deposito', worker_id: 'wPollo', id: falta.id, foto: { datos_base64: JPG } });
    assert.ok(D.caja_chica.wPollo.depositos[falta.id].comprobante);
    assert.equal((await ok(ent, 'adjuntar_comprobante', { tipo: 'deposito', worker_id: 'wPollo', id: falta.id, foto: { datos_base64: JPG } })).repetida, true, 'la misma foto otra vez: no hace nada');
    const OTRA = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 1]).toString('base64');
    assert.ok((await llamar(ent, 'adjuntar_comprobante', { tipo: 'deposito', worker_id: 'wPollo', id: falta.id, foto: { datos_base64: OTRA } })).error, 'otra foto no pisa la que está');
});

prueba('crear_licitacion y cambiar_estado_proyecto por el conector (proveedor buscado por nombre)', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    D.personal = { wDate: { nombre: 'Imprenta Demo', especialidad: 'imprenta' } };
    const RP = { rol: 'dueño', nombre: 'Renzo' };
    const b = await ok(ent, 'buscar_trabajador', { texto: 'imprenta' });
    assert.equal(b.trabajadores[0].worker_id, 'wDate');
    assert.ok((await llamar(ent, 'crear_licitacion', { cid: 'cliDemo', pid: 'proyDemo', worker_id: 'wDate', alcance: [{ descripcion: 'Vinil', monto: 120 }], idempotencia: 'wamid.c1' })).error, 'sin registrado_por no');
    const c = await ok(ent, 'crear_licitacion', { cid: 'cliDemo', pid: 'proyDemo', worker_id: 'wDate', tipo: 'grafico', alcance: [{ descripcion: 'Vinil', monto: 120 }], idempotencia: 'wamid.c1', registrado_por: RP });
    assert.match(c.version_de_trabajo.nota, /no tiene versiones/, 'dice con qué versión trabaja');
    ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.versiones = { v1: { nombre: 'V1 – Original', estado: 'aprobada' } };
    const lv = await ok(ent, 'listar_licitaciones', { cid: 'cliDemo', pid: 'proyDemo' });
    assert.equal(lv.version_de_trabajo.version_id, 'v1'); assert.match(lv.version_de_trabajo.nota, /aprobada/);
    delete ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.versiones;
    assert.equal(D.proyectos.cliDemo.proyDemo.licitaciones[c.lid].precio_propuesto, 120);
    assert.ok(D.personal.wDate.solicitudes[c.lid]);
    const alta = await ok(ent, 'registrar_trabajador', { nombre: 'Juan Grafico', tipo: 'graficos', telefono: '59170000000', idempotencia: 'wamid.t1', registrado_por: RP });
    assert.equal(alta.worker_id, 'Juan_Grafico'); assert.equal(D.personal.Juan_Grafico.tipo, 'graficos');
    // editar la ficha: propietario (y demás datos), sin cambiar la clave
    const ed = await ok(ent, 'editar_trabajador', { worker_id: 'Juan_Grafico', propietario: 'Juan Jesús Morales Arredondo', nit: '1234567', idempotencia: 'wamid.ed1', registrado_por: RP });
    assert.deepEqual(ed.cambiado.sort(), ['nit', 'propietario']); assert.equal(D.personal.Juan_Grafico.propietario, 'Juan Jesús Morales Arredondo');
    assert.equal((await ok(ent, 'buscar_trabajador', { texto: 'morales' })).trabajadores[0].worker_id, 'Juan_Grafico');
    assert.ok((await llamar(ent, 'editar_trabajador', { worker_id: 'Juan_Grafico', propietario: 'X', registrado_por: RP })).error, 'pide idempotencia');
    // Kay (WhatsApp) la puede usar por usar_conector: está en sus herramientas de escritura
    assert.match((await import('node:fs')).readFileSync(new URL('../../functions/kay-api.js', import.meta.url), 'utf8'), /ESCRITURA_KAY = new Set\(\[[^\]]*"editar_trabajador"/);
    const e = await ok(ent, 'cambiar_estado_proyecto', { cid: 'cliDemo', pid: 'proyDemo', estado: 'produccion', idempotencia: 'wamid.e1', registrado_por: RP });
    assert.equal(e.estado, 'produccion'); assert.equal(D.proyectos.cliDemo.proyDemo.estado, 'produccion');
    assert.ok((await llamar(ent, 'cambiar_estado_proyecto', { cid: 'cliDemo', pid: 'proyDemo', estado: 'volando', idempotencia: 'wamid.e2', registrado_por: RP })).error);
});

prueba('envíos de Kay: enviar_por_whatsapp y enviar_por_mail con confirmación, registro, límite por hora y archivos solo del bucket privado', async () => {
    const SV = require('../../functions/mcp/servicio.js');
    const ENV = require('../../functions/envios/index.js');
    const ent = crearEntorno();
    const archivos = { 'cotizaciones/counter.pdf': Buffer.from('%PDF-1.4 demo') };
    let empujes = 0;
    globalThis.__rubikDepsEnvios = {
        metaArchivo: async (r) => { if (!archivos[r]) throw new Error('404'); return { bytes: archivos[r].length, mime: 'application/pdf' }; },
        bajar: async (r) => archivos[r], empujar: async () => { empujes++; },
    };
    try {
        const svc = Object.assign({ nombre: 'oficina' }, SV.SERVICIOS.oficina);
        const T = SV.acotarHerramientas(H, svc);
        const nombres = T.definiciones().map((d) => d.name);
        assert.ok(nombres.includes('enviar_por_whatsapp') && nombres.includes('enviar_por_mail'), 'el token de la oficina las tiene');
        const ll = async (n, e) => { const r = await T.llamar(ent.almacen, svc.uid, n, e); return { error: !!r.isError, txt: r.content[0].text, json: (() => { try { return JSON.parse(r.content[0].text); } catch (x) { return null; } })() }; };
        const conf = { confirmado_por: 'Renzo', confirmacion: 'sí, mandalo', pedido_por: 'Tomás (oficina)' };
        const w = await ll('enviar_por_whatsapp', Object.assign({ numero: '70000001', mensaje: 'Hola, te paso la cotización', archivo_url: 'gs://rubik-bolivia-oficina/cotizaciones/counter.pdf', idempotencia: 'env-0001' }, conf));
        assert.equal(w.error, false, w.txt); assert.equal(w.json.destino, '59170000001'); assert.equal(w.json.estado, 'pendiente');
        const reg = ent.almacen.datos.envios_kay[w.json.envio_id];
        assert.equal(reg.pedido_por, 'Tomás (oficina)'); assert.equal(reg.confirmado_por, 'Renzo'); assert.equal(reg.archivo.nombre, 'counter.pdf'); assert.ok(reg.creado);
        const aviso = Object.values(ent.almacen.datos.avisos_kay).find((a) => a.tipo === 'enviar_whatsapp');
        assert.equal(aviso.datos.envio_id, w.json.envio_id); assert.equal(empujes, 1, 'Kay se entera al instante');
        assert.equal((await ll('enviar_por_whatsapp', Object.assign({ numero: '70000001', mensaje: 'Hola, te paso la cotización', idempotencia: 'env-0001' }, conf))).json.repetida, true, 'el reintento no duplica');
        // sin confirmación, URL externa, otro bucket, archivo inexistente, datos malos
        assert.ok((await ll('enviar_por_whatsapp', { numero: '70000001', mensaje: 'x', idempotencia: 'env-0002', confirmado_por: '', confirmacion: '' })).error);
        for (const u of ['https://evil.example/x.pdf', 'gs://otro-bucket/x.pdf', 'gs://rubik-bolivia-oficina/../secreto', 'gs://rubik-bolivia-oficina/no/existe.pdf']) {
            assert.ok((await ll('enviar_por_mail', Object.assign({ correo: 'a@b.com', asunto: 'x', mensaje: 'x', archivo_url: u, idempotencia: 'env-u-' + u.length }, conf))).error, u);
        }
        assert.ok((await ll('enviar_por_mail', Object.assign({ correo: 'malo', asunto: 'x', mensaje: 'x', idempotencia: 'env-0003' }, conf))).error);
        assert.ok((await ll('enviar_por_whatsapp', Object.assign({ numero: '12', mensaje: 'x', idempotencia: 'env-0004' }, conf))).error);
        const m = await ll('enviar_por_mail', Object.assign({ correo: 'Cliente@Demo.bo', asunto: 'Cotización', mensaje: 'Adjunto', idempotencia: 'env-0005' }, conf));
        assert.equal(m.json.destino, 'cliente@demo.bo');
        // límite por hora
        ent.almacen.datos.config = Object.assign(ent.almacen.datos.config || {}, { envios_kay: { limite_hora: 2 } });
        const lim = await ll('enviar_por_mail', Object.assign({ correo: 'x@demo.bo', asunto: 'x', mensaje: 'x', idempotencia: 'env-0006' }, conf));
        assert.ok(lim.error && /Límite/.test(lim.txt), lim.txt);
        // Kay: archivo, resultado y registro
        const al = acotar(ent.almacen, ENV.RUTAS);
        const ar = await ENV.archivoDe(al, { id: w.json.envio_id }, globalThis.__rubikDepsEnvios);
        assert.equal(Buffer.from(ar.base64, 'base64').toString(), '%PDF-1.4 demo');
        await ENV.resultado(al, { id: w.json.envio_id, estado: 'enviado', detalle: 'wamid.x' });
        const rg = await ENV.registro(al, {});
        assert.equal(rg.envios.find((e) => e.id === w.json.envio_id).estado, 'enviado'); assert.equal(rg.envios.length, 2);
    } finally { delete globalThis.__rubikDepsEnvios; }
});

// ------------------------------------------------------------------ imágenes propias del dueño (Blender): poner_imagen_item / poner_imagen_proyecto
const IMGP = require('../../functions/mcp/imagenes-propias.js');
const SHARP = require('../../functions/node_modules/sharp');
const imgDe = (fmt, w = 64, h = 48) => SHARP({ create: { width: w, height: h, channels: 3, background: '#3366aa' } })[fmt]().toBuffer();
/** Red simulada: url → { status, buf, location }. Nada sale a internet. */
function redFalsa(mapa, ips = { 'renders.example.com': '93.184.216.34', 'interno.example.com': '10.0.0.5' }) {
    const pedidas = [];
    IMGP.configurarRed({
        resolver: async (h) => { if (!ips[h]) throw new Error('ENOTFOUND'); return [{ address: ips[h] }]; },
        fetch: async (u) => {
            pedidas.push(u);
            const r = mapa[u] || { status: 404 };
            const hdr = new Map(Object.entries(r.location ? { location: r.location } : { 'content-length': String(r.largo || (r.buf ? r.buf.length : 0)) }));
            return { status: r.status || 200, ok: (r.status || 200) < 300, headers: { get: (k) => hdr.get(k) || null }, arrayBuffer: async () => r.buf, body: null };
        },
    });
    return pedidas;
}

prueba('poner_imagen_item: en el presupuesto, principal si no tiene; si ya tiene, referencia; principal:true mueve la anterior; nada se borra', async () => {
    const ent = crearEntorno();
    const png = await imgDe('png');
    const pedidas = redFalsa({ 'https://renders.example.com/a.png?firma=1': { buf: png } });
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const a = await ok(ent, 'poner_imagen_item', { ...P, item: 'itExistente', url: 'https://renders.example.com/a.png?firma=1', nombre: 'mesa-frontal.png', origen: 'render_oficina' });
    assert.deepEqual(pedidas, ['https://renders.example.com/a.png?firma=1']);
    assert.equal(a.como, 'principal'); assert.deepEqual(a.en, ['presupuesto']); assert.ok(a.respaldo);
    let it = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[1];
    assert.match(it.img, /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/.+\/o\/presupuesto%2Fimg_item_proyDemo_.+\.jpg\?alt=media&token=/);
    const f = ent.almacen.archivos.get(decodeURIComponent(/\/o\/([^?]+)/.exec(it.img)[1]));
    assert.equal(f.mime, 'image/jpeg'); assert.equal(f.buf[0], 0xff);
    assert.equal(it.img_info.origen, 'render_oficina'); assert.equal(it.img_info.nombre, 'mesa-frontal.png');
    const primera = it.img;
    // segunda (base64, webp): ya tiene principal → referencia
    const b = await ok(ent, 'poner_imagen_item', { ...P, item: '1', datos_base64: (await imgDe('webp')).toString('base64'), nombre: 'detalle.webp', origen: 'dueño' });
    assert.equal(b.como, 'referencia');
    it = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[1];
    assert.equal(it.img, primera); assert.equal(it.cortes.length, 1);
    // tercera como principal: la anterior pasa a cortes
    const c = await ok(ent, 'poner_imagen_item', { ...P, item: 'itExistente', datos_base64: 'data:image/jpeg;base64,' + (await imgDe('jpeg')).toString('base64'), nombre: 'final.jpg', origen: 'dueño', principal: true });
    assert.equal(c.como, 'principal');
    it = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[1];
    assert.notEqual(it.img, primera); assert.ok(it.cortes.includes(primera)); assert.equal(it.cortes.length, 2);
    assert.deepEqual(it.img_historial.map((h) => h.como), ['principal', 'referencia', 'principal']);
    assert.deepEqual(it.img_historial.map((h) => h.origen), ['render_oficina', 'dueño', 'dueño']);
});

prueba('poner_imagen_item: valida tipo, tamaño, url https pública, firma vencida y el ítem', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo', item: 'itExistente', nombre: 'x.png', origen: 'render_oficina' };
    redFalsa({ 'https://renders.example.com/vencida.png': { status: 403 }, 'https://renders.example.com/grande.png': { buf: Buffer.alloc(10), largo: 16 * 1024 * 1024 },
        'https://renders.example.com/salta': { status: 302, location: 'https://interno.example.com/x.png' } });
    const err = async (entrada, re) => { const r = await llamar(ent, 'poner_imagen_item', { ...P, ...entrada }); assert.ok(r.error, r.texto); assert.match(r.texto, re); };
    await err({ datos_base64: Buffer.from('GIF89a-no-sirve').toString('base64') }, /PNG, JPG o WEBP/);
    await err({ datos_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64') }, /no se pudo leer la imagen/);
    await err({ datos_base64: 'A'.repeat(21 * 1024 * 1024) }, /más de 15 MB/);
    await err({}, /url o datos_base64/);
    await err({ url: 'http://renders.example.com/a.png' }, /https/);
    await err({ url: 'https://169.254.169.254/x' }, /servidor público/);
    await err({ url: 'https://metadata.google.internal/x' }, /servidor público/);
    await err({ url: 'https://interno.example.com/x.png' }, /red interna/);
    await err({ url: 'https://renders.example.com/salta' }, /red interna/);
    await err({ url: 'https://renders.example.com/vencida.png' }, /HTTP 403.*firma/);
    await err({ url: 'https://renders.example.com/grande.png' }, /más de 15 MB/);
    await err({ origen: 'gemini', datos_base64: (await imgDe('png')).toString('base64') }, /entrada_invalida|origen/);
    await err({ item: 'noExiste', datos_base64: (await imgDe('png')).toString('base64') }, /no hay un ítem/);
    await err({ item: '0', datos_base64: (await imgDe('png')).toString('base64') }, /no hay un ítem/);   // el 0 es un capítulo
    assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items[1].img, undefined, 'nada cambió');
});

prueba('poner_imagen_item: en el borrador; al aplicar pasa al presupuesto y al re-aplicar no se pierde ninguna imagen', async () => {
    const ent = crearEntorno();
    const { item: aplicado } = await cotizacionViejaDeLaApp(ent);
    const C = { cid: 'cliDemo', pid: 'proyDemo', conv: 'principal' };
    // ya aplicado: va a borrador y presupuesto
    const a = await ok(ent, 'poner_imagen_item', { ...C, item: aplicado.id, datos_base64: (await imgDe('png')).toString('base64'), nombre: 'mostrador.png', origen: 'render_oficina' });
    assert.deepEqual(a.en.sort(), ['borrador', 'presupuesto']);
    const pres = () => ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.find((x) => x.id === aplicado.id);
    const borr = () => B2.normalizar(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.borrador).capitulos[0].items[0];
    assert.equal(pres().img, a.img); assert.equal(borr().img, a.img);
    // en la app cambian la imagen del presupuesto (más nueva) y se re-aplica el borrador: queda la del presupuesto, la del borrador en cortes
    ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.find((x) => x.id === aplicado.id).img = 'https://app.example/nueva.jpg';
    const conf = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo de nuevo' });
    await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: conf.origen });
    assert.equal(pres().img, 'https://app.example/nueva.jpg'); assert.ok(pres().cortes.includes(a.img)); assert.equal(pres().img_historial.length, 1);
    // ítem nuevo solo en el borrador: no toca el presupuesto hasta aplicar
    const ab = await ok(ent, 'abrir_cotizacion', { cid: 'cliDemo', pid: 'proyDemo', titulo: 'Letrero' });
    const C2 = { cid: 'cliDemo', pid: 'proyDemo', conv: ab.conv };
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C2, texto: 'letrero de 2 m' });
    const arm = await ok(ent, 'armar_borrador', { ...C2, operaciones: [{ op: 'capitulo', nombre: 'Letrero' }, { op: 'item', capitulo: 'Letrero', desc: 'Letrero', und: 'pza', caracteristicas: [{ texto: 'Letrero de 2 m', origen: m.origen }] },
        { op: 'fila', item: 'Letrero', tipo: 'mat', d: 'MDF', clave: 'MDF_18', q: 1, origen_q: m.origen }] });
    const idL = B2.normalizar(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente.conversaciones[ab.conv].borrador).capitulos[0].items[0].id;
    const n0 = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.length;
    const b = await ok(ent, 'poner_imagen_item', { ...C2, item: idL, datos_base64: (await imgDe('jpeg')).toString('base64'), nombre: 'letrero.jpg', origen: 'dueño' });
    assert.deepEqual(b.en, ['borrador']); assert.equal(ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.length, n0);
    assert.ok((await ok(ent, 'ver_borrador', C2)).capitulos, 'el borrador se sigue leyendo');
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C2, texto: 'aplicalo' });
    await ok(ent, 'aplicar_al_presupuesto', { ...C2, confirmacion: si.origen });
    const nuevo = ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items.find((x) => x.id === idL);
    assert.equal(nuevo.img, b.img); assert.equal(nuevo.img_info.origen, 'dueño');
    assert.match((await llamar(ent, 'poner_imagen_item', { ...C2, item: 'otro', datos_base64: (await imgDe('png')).toString('base64'), nombre: 'x', origen: 'dueño' })).texto, /no hay un ítem otro en el borrador/);
});

prueba('poner_imagen_proyecto: portada del proyecto, la anterior queda en el historial; el token de la oficina la puede usar', async () => {
    const ent = crearEntorno();
    redFalsa({ 'https://renders.example.com/portada.webp': { buf: await imgDe('webp', 300, 200) } });
    const p = () => ent.almacen.datos.proyectos.cliDemo.proyDemo;
    p().img = 'https://app.example/portada-vieja.jpg';
    const r = await ok(ent, 'poner_imagen_proyecto', { cid: 'cliDemo', pid: 'proyDemo', url: 'https://renders.example.com/portada.webp', nombre: 'portada.webp' });
    assert.match(p().img, /portadas%2Fproy_mcp_proyDemo_.+\.jpg\?alt=media&token=/);
    assert.equal(p().img_info.origen, 'dueño'); assert.equal(r.px, '300×200');
    assert.deepEqual(Object.values(p().img_historial).map((h) => h.url), ['https://app.example/portada-vieja.jpg']);
    assert.ok((await llamar(ent, 'poner_imagen_proyecto', { cid: 'cliDemo', pid: 'noExiste', url: 'https://renders.example.com/portada.webp', nombre: 'x' })).error);
    const SVx = require('../../functions/mcp/servicio.js');
    const T = SVx.acotarHerramientas(H, SVx.SERVICIOS.oficina);
    assert.ok(T.definiciones().some((d) => d.name === 'poner_imagen_item') && T.definiciones().some((d) => d.name === 'poner_imagen_proyecto'));
});
const B2 = require('../../functions/agente/compartido/agente-borrador.js');

// ------------------------------------------------------------------ impuestos, entrega y PDF del presupuesto (functions/mcp/presupuesto-extra.js)
prueba('presupuesto_total de cambiar_impuestos: solo la versión de trabajo (sin versiones, todo como siempre)', async () => {
    const PX = require('../../functions/mcp/presupuesto-extra.js');
    const items = [{ type: 'chapter', name: 'A' }, { desc: 'x', cant: 2, pu: 100 }, { type: 'chapter', name: 'A', version_id: 'v2' }, { desc: 'x', cant: 3, pu: 100, version_id: 'v2' }];
    assert.equal(PX.totales({ items: items.slice(0, 2) }, false).total, 200);
    assert.equal(PX.totales({ items, versiones: { v1: { nombre: 'V1', estado: 'archivada' }, v2: { nombre: 'V2', estado: 'aprobada' } } }, true).total, 348);   // 300 × 1,16
});
prueba('cambiar_impuestos: IVA 13% + IT 3% como calcGlobal de la app, con respaldo y presupuesto_total', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const p = () => ent.almacen.datos.proyectos.cliDemo.proyDemo;
    p().presupuesto.descuento_pct = 10;
    const a = await ok(ent, 'cambiar_impuestos', { ...P, impuestos: true });
    // subtotal 2×750 = 1500 (el apagado no suma), −10% = 1350, +16% = 1566
    assert.deepEqual(a.totales, { subtotal: 1500, descuento: 150, iva: 175.5, it: 40.5, total: 1566 });
    assert.equal(p().presupuesto.impuestos, true); assert.equal(p().presupuesto_total, 1566); assert.ok(a.respaldo);
    assert.ok((await ok(ent, 'cambiar_impuestos', { ...P, impuestos: true })).sin_cambio);
    const b = await ok(ent, 'cambiar_impuestos', { ...P, impuestos: false });
    assert.equal(b.totales.total, 1350); assert.equal(p().presupuesto.impuestos, false); assert.equal(p().presupuesto_total, 1350);
    assert.equal((await ok(ent, 'ver_presupuesto', P)).impuestos, undefined);
    assert.ok((await llamar(ent, 'cambiar_impuestos', { cid: 'cliDemo', pid: 'proyOtro', impuestos: true })).error, 'sin presupuesto');
    assert.ok((await llamar(ent, 'cambiar_impuestos', { ...P, impuestos: 'si' })).error);
});

prueba('cambiar_entrega: plazo o fecha en presupuesto/cond/entrega; se lee en ver_presupuesto; vacío la borra', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const p = () => ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto;
    p().cond = { pago: '50% / 50%', validez: '15 días' };
    assert.equal((await ok(ent, 'cambiar_entrega', { ...P, entrega: '  15 días   hábiles ' })).entrega, '15 días hábiles');
    assert.deepEqual(p().cond, { pago: '50% / 50%', validez: '15 días', entrega: '15 días hábiles' });
    assert.equal((await ok(ent, 'ver_presupuesto', P)).entrega, '15 días hábiles');
    assert.equal((await ok(ent, 'cambiar_entrega', { ...P, entrega: '20/12/2026' })).anterior, '15 días hábiles');
    await ok(ent, 'cambiar_entrega', { ...P, entrega: '' });
    assert.equal(p().cond.entrega, undefined); assert.equal(p().cond.pago, '50% / 50%');
    assert.ok((await llamar(ent, 'cambiar_entrega', { ...P, entrega: 'x'.repeat(81) })).error);
});

prueba('generar_pdf_presupuesto: mismo generador que la app, con la entrega en condiciones y enlace de descarga', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.cond = { pago: '50% / 50%', validez: '15 días', entrega: '15 días hábiles' };
    ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.impuestos = true;
    const r = await ok(ent, 'generar_pdf_presupuesto', P);
    assert.match(r.nombre, /^\d{4}_PROYECTO_DEMO_CLIENTE_DEMO\.pdf$/);
    assert.match(r.url, /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/.+\/o\/documentos%2FcliDemo%2FproyDemo%2F.+\.pdf\?alt=media&token=/);
    const f = ent.almacen.archivos.get(`documentos/cliDemo/proyDemo/${r.nombre}`);
    assert.equal(f.mime, 'application/pdf'); assert.equal(f.buf.slice(0, 4).toString(), '%PDF'); assert.ok(r.paginas >= 1);
    const texto = f.buf.toString('latin1');
    assert.ok(texto.includes('Entrega: 15 d') && texto.includes('Mesa demo'), 'la entrega y los ítems salen en el PDF');
    const r2x = await ok(ent, 'generar_pdf_presupuesto', { ...P, modo: 'impuestos_por_item' });
    assert.match(r2x.nombre, /_CON_IMP\.pdf$/);
    assert.match((await llamar(ent, 'generar_pdf_presupuesto', { cid: 'cliDemo', pid: 'proyOtro' })).texto, /no tiene presupuesto/);
    const SVx = require('../../functions/mcp/servicio.js');
    const nombres = SVx.acotarHerramientas(H, SVx.SERVICIOS.oficina).definiciones().map((d) => d.name);
    ['cambiar_impuestos', 'cambiar_entrega', 'generar_pdf_presupuesto'].forEach((n) => assert.ok(nombres.includes(n), n));
});

prueba('generar_pdf_presupuesto con version: la V2 no activa, sin activarla ni tocar totales; nombre con acentos; errores claros', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const pr = () => ent.almacen.datos.proyectos.cliDemo.proyDemo;
    pr().nombre = 'LETRERO CHIVAS REGAL';
    pr().presupuesto = { items: [
        { type: 'item', id: 'a', desc: 'Letrero simple', und: 'pza', cant: 1, pu: 1000, version_id: 'v1' },
        { type: 'item', id: 'b', desc: 'Letrero corpóreo con cantos dorados', und: 'pza', cant: 1, pu: 2500, version_id: 'v2' },
    ], versiones: { v1: { nombre: 'V1 – Original', estado: 'activa' }, v2: { nombre: 'Versión 2 Letrero corpóreo + cantos dorados', estado: 'borrador' } } };
    pr().presupuesto_total = 1000;
    const antes = JSON.stringify(pr().presupuesto);
    for (const version of ['v2', '2', 'V2']) {
        const r = await ok(ent, 'generar_pdf_presupuesto', { ...P, version });
        assert.match(r.nombre, /Versión 2/, 'el nombre para el cliente conserva los acentos');
        assert.match(r.url, /documentos%2FcliDemo%2FproyDemo%2FLETRERO_CHIVAS_REGAL_-_Cliente_Demo_-_Version_2_Letrero_corporeo_cantos_dorados\.pdf\?alt=media&token=/);
        const f = [...ent.almacen.archivos.keys()].find((k) => /Version_2/.test(k));
        const txt = ent.almacen.archivos.get(f).buf.toString('latin1');
        assert.ok(txt.includes('cantos dorados') && !txt.includes('Letrero simple'), 'sale SOLO la V2');
    }
    assert.equal(JSON.stringify(pr().presupuesto), antes, 'no activa la V2'); assert.equal(pr().presupuesto_total, 1000, 'no toca el total');
    const sinV = await ok(ent, 'generar_pdf_presupuesto', P);
    assert.match(sinV.nombre, /V1/); assert.equal(sinV.version, 'V1 – Original');
    assert.match((await llamar(ent, 'generar_pdf_presupuesto', { ...P, version: 'v9' })).texto, /no existe la versión "v9".*v2 \(Versión 2/);
    // si Storage falla, el motivo dice qué archivo y por qué
    const sube = ent.almacen.subirArchivo;
    ent.almacen.subirArchivo = async () => { throw new Error('sin permiso'); };
    assert.match((await llamar(ent, 'generar_pdf_presupuesto', { ...P, version: '2' })).texto, /PDF "LETRERO CHIVAS REGAL - Cliente Demo - Versión 2.*no se pudo guardar en Storage \(documentos\/cliDemo\/proyDemo\/LETRERO_CHIVAS.*\): sin permiso/);
    ent.almacen.subirArchivo = sube;
});

prueba('recargos POR ÍTEM en el op item (dueño:), en el resumen, al aplicar (APU + PDF), recargos a mano conservados y calcular_recargo_para_precio', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const ab = await ok(ent, 'abrir_cotizacion', { ...P, titulo: 'Bastidores' });
    const C = { ...P, conv: ab.conv };
    const m = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'Bastidor de firmas 10 m2 y faldón 6 m2, MDF y carpintería; cs 20, ind 10; bastidor con 25 de utilidad y faldón con 12' });
    const base = [{ op: 'recargos', cs: 20, ind: 10, util: 50, origen: m.origen }, { op: 'capitulo', nombre: 'Bastidores' }];
    const item = (desc, util) => [
        { op: 'item', capitulo: 'Bastidores', desc, und: 'm2', cant: 10, cant_origen: m.origen, caracteristicas: [{ texto: 'Bastidor con lona impresa' }], recargos: util == null ? undefined : { util, origen: m.origen } },
        { op: 'fila', item: desc, tipo: 'mat', d: 'MDF', clave: 'MDF_18', q: 0.1, origen_q: m.origen },
        { op: 'fila', item: desc, tipo: 'mo', d: 'Carpintería', clave: 'CARPINTERIA', q: 1, origen_q: m.origen },
    ];
    const r = await ok(ent, 'armar_borrador', { ...C, operaciones: [...base, ...item('Bastidor de firmas', 25), ...item('Faldón bastidor con lona', 12), ...item('Toldo general')] });
    assert.equal(r.rechazadas.length, 0, JSON.stringify(r.rechazadas));
    let its = (await ok(ent, 'ver_borrador', C)).capitulos[0].items;
    const [bf, fa, to] = its;
    // directo = 25 (MDF 0,1 × 250) + 80 × 1,2 (MO + cs 20 %) = 121; × 1,10 ind
    assert.equal(bf.pu, 166.38); assert.equal(fa.pu, 149.07); assert.equal(to.pu, 199.65);   // 133,1 × 1,25 / 1,12 / 1,50
    assert.match(bf.recargos, /^20\/10\/25 % cs\/ind\/util \(propios del ítem\)$/);
    assert.match(to.recargos, /^20\/10\/50 % cs\/ind\/util \(generales\)$/);
    // sin dueño: se rechaza con motivo
    const sinDueno = await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'item', id: to.id, recargos: { util: 5, origen: 'supuesto:barato' } }] });
    assert.match(sinDueno.rechazadas[0].motivo, /los decide el dueño/);
    // null: vuelve a los generales
    await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'item', id: to.id, recargos: { util: 7, origen: m.origen } }] });
    assert.equal((await ok(ent, 'ver_borrador', C)).capitulos[0].items[2].pu, 142.42);
    await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'item', id: to.id, recargos: null }] });
    assert.equal((await ok(ent, 'ver_borrador', C)).capitulos[0].items[2].pu, 199.65);
    // calcular_recargo_para_precio: Bs 220/m² facturado (con IVA+IT) → utilidad necesaria, sin aplicar nada
    const antes = JSON.stringify(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente);
    const calc = await ok(ent, 'calcular_recargo_para_precio', { ...C, item: bf.id, precio_objetivo: 220, por: 'm2', con_impuestos: true });
    assert.equal(calc.recargos_actuales.util, 25); assert.equal(calc.recargos_actuales.de, 'propios del ítem');
    assert.equal(calc.utilidad_necesaria, 42.4907);   // 220 / 1,16 = 189,66 → 189,66 / 133,1 − 1
    assert.ok(Math.abs(calc.precio_resultante.por_m2 - 220) <= 0.01); assert.match(calc.redondeo || 'exacto', /centavos|exacto/);
    assert.equal(JSON.stringify(ent.almacen.datos.proyectos.cliDemo.proyDemo.agente), antes, 'no cambia nada');
    assert.match((await llamar(ent, 'calcular_recargo_para_precio', { ...C, item: bf.id, precio_objetivo: 220, por: 'm2' })).texto, /utilidad_necesaria/);
    // aplicar: el APU del presupuesto lleva los recargos de cada ítem (el campo que edita la app)
    const si = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo' });
    await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: si.origen });
    const pres = () => ent.almacen.datos.proyectos.cliDemo.proyDemo.presupuesto.items;
    const enP = (id) => pres().find((x) => x && x.id === id);
    assert.deepEqual([enP(bf.id).apu.cs, enP(bf.id).apu.ind, enP(bf.id).apu.util, enP(bf.id).pu], [20, 10, 25, 166.38]);
    assert.deepEqual([enP(fa.id).apu.util, enP(fa.id).pu], [12, 149.07]);
    assert.deepEqual([enP(to.id).apu.util, enP(to.id).pu], [50, 199.65]);
    // el PDF muestra esos precios
    const pdf = await ok(ent, 'generar_pdf_presupuesto', P);
    const pdfBuf = [...ent.almacen.archivos.entries()].find(([k]) => k.startsWith('documentos/cliDemo/proyDemo/'))[1].buf;
    if (process.env.PDF_SALIDA) (await import('node:fs')).writeFileSync(process.env.PDF_SALIDA, pdfBuf);   // para revisarlo a ojo
    const txt = pdfBuf.toString('latin1');
    assert.ok(pdf.url && txt.includes('166,38') && txt.includes('149,07') && txt.includes('199,65'), 'el PDF con los pu de cada ítem');
    // el dueño cambia A MANO en la app la utilidad del toldo; al re-aplicar sin recargos propios, se conservan los de la app
    enP(to.id).apu.util = 40; enP(to.id).pu = 186.34;
    const si2 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo de nuevo' });
    const ap2 = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: si2.origen });
    assert.equal(enP(to.id).apu.util, 40); assert.equal(enP(to.id).pu, 186.34);
    assert.equal(ap2.recargos_conservados.items.length, 1); assert.match(ap2.recargos_conservados.items[0].recargos, /20\/10\/40/);
    assert.equal(enP(bf.id).apu.util, 25, 'los que no tocó siguen igual');
    // y si el borrador trae recargos propios para ese ítem, mandan los del borrador
    await ok(ent, 'armar_borrador', { ...C, operaciones: [{ op: 'item', id: to.id, recargos: { util: 7, origen: m.origen } }] });
    const si3 = await ok(ent, 'registrar_mensaje_del_dueno', { ...C, texto: 'aplicalo con 7' });
    const ap3 = await ok(ent, 'aplicar_al_presupuesto', { ...C, confirmacion: si3.origen });
    assert.equal(enP(to.id).apu.util, 7); assert.equal(ap3.recargos_conservados, undefined);
    // sin conv: sobre el presupuesto aplicado
    const calcP = await ok(ent, 'calcular_recargo_para_precio', { ...P, item: to.id, precio_objetivo: 150, por: 'und' });
    assert.equal(calcP.recargos_actuales.util, 7); assert.ok(Math.abs(calcP.precio_resultante.por_und - 150) <= 0.01);
    assert.match((await llamar(ent, 'calcular_recargo_para_precio', { ...P, item: 'itExistente', precio_objetivo: 900, por: 'm2' })).texto, /m2_por_unidad/);
});

prueba('ver_cobros_proyecto y ver_saldos: venta, cobrado, saldo, pagos con medio, proveedores; solo lectura', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const pr = ent.almacen.datos.proyectos.cliDemo.proyDemo;   // presupuesto: 2 × 750 (el apagado no suma) = 1500
    pr.presupuesto.impuestos = true;
    pr.pagos = { c1_0: { monto: 800, fecha: '2026-11-02', nota: 'Anticipo 50%', cobro_id: 'c1' }, p2: { monto: 200, fecha: '2026-11-20', nota: 'a cuenta' } };
    pr.historial_compras = { k1: { proveedor: 'Maderas SRL', total: 300, fecha: '2026-11-05', nota: 'MDF' }, k2: { proveedor: 'Anulada', total: 999, fecha: '2026-11-06', anulada: true } };
    ent.almacen.datos.cobros = { c1: { medio: 'transferencia', monto: 800, cid: 'cliDemo' } };
    const antes = JSON.stringify(ent.almacen.datos);
    const r = await ok(ent, 'ver_cobros_proyecto', P);
    assert.equal(r.venta.presupuesto_sin_impuestos, 1500); assert.equal(r.venta.presupuesto_con_impuestos, 1740);
    assert.equal(r.venta.total_a_cobrar, 1740); assert.match(r.venta.impuestos_en_el_presupuesto, /^sí/);
    assert.equal(r.cobrado, 1000); assert.equal(r.saldo_por_cobrar, 740);
    assert.deepEqual(r.pagos.map((p) => [p.fecha, p.monto, p.medio, p.nota]), [['2026-11-02', 800, 'transferencia', 'Anticipo 50%'], ['2026-11-20', 200, null, 'a cuenta']]);
    assert.equal(r.proveedores.compras, 300); assert.deepEqual(r.proveedores.detalle.map((c) => c.proveedor), ['Maderas SRL']);
    // monto de cierre manda (igual que el panel)
    pr.monto_cierre = 2000;
    const c = await ok(ent, 'ver_cobros_proyecto', P);
    assert.equal(c.venta.total_a_cobrar, 2000); assert.equal(c.saldo_por_cobrar, 1000); assert.match(c.venta.de_donde, /monto de cierre/);
    delete pr.monto_cierre;
    assert.match((await llamar(ent, 'ver_cobros_proyecto', { cid: 'cliDemo', pid: 'noExiste' })).texto, /no existe el proyecto/);
    // ver_saldos: solo contratados con saldo (proyOtro está en cotización)
    const s = await ok(ent, 'ver_saldos', { cid: 'cliDemo' });
    assert.deepEqual(s.proyectos.map((x) => [x.pid, x.saldo]), [['proyDemo', 740]]); assert.equal(s.saldo_total, 740);
    assert.equal((await ok(ent, 'ver_saldos', {})).saldo_total, 740);
    assert.match((await llamar(ent, 'ver_saldos', { cid: 'noHay' })).texto, /no existe el cliente/);
    // con todo pagado, no aparece
    pr.pagos.p3 = { monto: 740, fecha: '2026-12-01' };
    assert.equal((await ok(ent, 'ver_saldos', { cid: 'cliDemo' })).proyectos.length, 0);
    delete pr.pagos.p3;
    assert.equal(JSON.stringify(ent.almacen.datos), antes, 'no cambia nada');
    ['ver_cobros_proyecto', 'ver_saldos'].forEach((n) => assert.equal(H.definiciones().find((d) => d.name === n).annotations.readOnlyHint, true));
});

prueba('registrar_compra: la factura de gasolina del proyecto (egreso, gasto del proyecto, crédito fiscal, proveedor) sin duplicar', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const pedido = { ...P, proveedor: 'Surtidor Vardona', nit: '2813344018', factura: '895331', fecha: '2026-12-11', total: 349.94,
        detalle: [{ material: 'Gasolina especial', cantidad: 50.279, unidad: 'L', precio: 6.96 }], medio_pago: 'qr', a_nombre_de: 'BALEL CARDENA S.R.L.' };
    const r = await ok(ent, 'registrar_compra', pedido);
    assert.ok(r.id); assert.equal(r.repetida, false); assert.match(r.credito_fiscal, /^sí/);
    const d = ent.almacen.datos;
    const c = d.compras[r.id];
    assert.equal(c.total, 349.94); assert.equal(c.proyecto.pid, 'proyDemo'); assert.equal(c.pagado_con.medio, 'qr'); assert.match(c.nota, /a nombre de BALEL CARDENA S\.R\.L\./);
    assert.equal(d.proyectos.cliDemo.proyDemo.historial_compras[r.id].total, 349.94, 'gasto del proyecto');
    assert.equal(d.compras_facturadas[r.id].nro_factura, '895331'); assert.equal(d.compras_facturadas[r.id].nit, '2813344018');
    assert.equal(c.factura.fecha, '2026-12-11');
    // la misma factura otra vez: no se duplica
    const otra = await ok(ent, 'registrar_compra', pedido);
    assert.equal(otra.repetida, true); assert.equal(otra.id, r.id);
    assert.equal(Object.keys(d.compras).length, 1);
    assert.match((await llamar(ent, 'registrar_compra', { ...pedido, idempotencia: 'otro-mensaje-123' })).texto, /ya está registrada/);
    // ver_cobros_proyecto la muestra entre los proveedores
    assert.ok((await ok(ent, 'ver_cobros_proyecto', P)).proveedores.detalle.some((x) => x.proveedor === 'Surtidor Vardona'));
    assert.match((await llamar(ent, 'registrar_compra', { ...P, total: 10, proveedor: 'X', factura: '1', nit: '12' })).texto, /NIT/);
    assert.ok((await llamar(ent, 'registrar_compra', { ...P, total: 10, medio_pago: 'bitcoin' })).error);
});

prueba('rendicion_proyecto e informe_final_proyecto: presupuesto vs real, gastos con comprobante, mano de obra, cobros y faltantes; solo lectura', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const D = ent.almacen.datos, pr = D.proyectos.cliDemo.proyDemo;
    // presupuesto 2 × 750 = 1500 (utilidad 50 % → costo presupuestado 1000)
    pr.pagos = { c1_0: { monto: 1000, fecha: '2026-12-01', nota: 'Anticipo' } };
    await ok(ent, 'registrar_compra', { ...P, proveedor: 'Maderas SRL', nit: '1020304050', factura: '77', fecha: '2026-12-02', total: 300, medio_pago: 'qr' });
    await ok(ent, 'registrar_compra', { ...P, proveedor: 'Ferretería sin factura', fecha: '2026-12-03', total: 50, medio_pago: 'efectivo' });
    D.caja_chica = { w1: { nombre: 'Pepe', gastos: { g1: { pid: 'proyDemo', monto: 40, fecha: '2026-12-04', concepto: 'Tornillos', estado: 'aprobado', comprobante: 'https://firebasestorage.googleapis.com/x' },
        g2: { pid: 'proyDemo', monto: 15, fecha: '2026-12-05', concepto: 'Taxi', estado: 'pendiente' } } } };
    pr.licitaciones = { L1: { worker_id: 'wX', worker_name: 'Juan Pintor', estado: 'aprobado', precio_final: 200, pagos: { p1: { monto: 150, fecha: '2026-12-06', concepto: 'Adelanto' } } } };
    const antes = JSON.stringify(D);
    const r = await ok(ent, 'rendicion_proyecto', P);
    assert.equal(r.presupuesto.venta, 1500); assert.equal(r.presupuesto.costo_presupuestado, 1000, 'pu sin la utilidad de 50 %'); assert.equal(r.presupuesto.margen_presupuestado, 500);
    assert.equal(r.real.compras, 350); assert.equal(r.real.caja_chica, 40); assert.equal(r.real.mano_obra_contratada, 200); assert.equal(r.real.mano_obra_pagada, 150);
    assert.equal(r.real.costo_total, 590); assert.equal(r.real.margen, 910); assert.equal(r.real.margen_pct, 60.67);
    assert.equal(r.cobros.cobrado, 1000); assert.equal(r.cobros.saldo_por_cobrar, 500);
    const conFac = r.gastos.find((g) => g.nro === '77');
    assert.equal(conFac.documento, 'factura'); assert.equal(conFac.credito_fiscal, true); assert.equal(conFac.medio, 'qr');
    assert.equal(r.gastos.find((g) => g.proveedor === 'Ferretería sin factura').documento, 'recibo');
    assert.equal(r.gastos.find((g) => g.tipo === 'caja_chica').quien, 'Pepe');
    const falt = r.faltantes.map((x) => x.que).join(' | ');
    assert.match(falt, /gasto sin comprobante/); assert.match(falt, /pago a trabajador sin comprobante/); assert.match(falt, /saldo por pagar/);
    assert.match(falt, /caja chica por aprobar/); assert.match(falt, /saldo por cobrar/);
    assert.equal(r.mano_obra[0].saldo, 50); assert.equal(r.sociedad, undefined, 'proyecto de Rubik');
    assert.equal(JSON.stringify(D), antes, 'no cambia nada');
    // informe final en PDF
    const inf = await ok(ent, 'informe_final_proyecto', P);
    assert.match(inf.nombre, /^informe_final_Proyecto_demo_\d{4}-\d{2}-\d{2}\.pdf$/);
    assert.match(inf.url, /documentos%2FcliDemo%2FproyDemo%2Finforme_final_/);
    const txt = ent.almacen.archivos.get(`documentos/cliDemo/proyDemo/${inf.nombre}`).buf.toString('latin1');
    assert.ok(txt.startsWith('%PDF') && txt.includes('INFORME FINAL') && txt.includes('Maderas SRL') && txt.includes('SALDO POR COBRAR') && txt.includes('/URI'), 'PDF con gastos y enlaces');
    assert.equal(inf.resumen.faltantes, r.faltantes.length);
    assert.match((await llamar(ent, 'rendicion_proyecto', { cid: 'cliDemo', pid: 'noHay' })).texto, /no existe el proyecto/);
});

prueba('mover_proyecto_espacio: vista previa sin cambios, con confirmado pasa a la sociedad (ids iguales, respaldo, cotizaciones); crear_proyecto con espacio', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const D = ent.almacen.datos;
    const ab = await ok(ent, 'abrir_cotizacion', { ...P, titulo: 'Para la sociedad' });
    const antes = JSON.stringify(D.proyectos.cliDemo.proyDemo);
    const v = await ok(ent, 'mover_proyecto_espacio', { ...P, espacio: 'sociedad', vista_previa: true });
    assert.equal(v.vista_previa, true); assert.equal(v.espacio_antes, 'rubik'); assert.equal(v.espacio_despues, 'sociedad'); assert.equal(v.cotizaciones, 1);
    assert.equal(JSON.stringify(D.proyectos.cliDemo.proyDemo), antes, 'la vista previa no cambia nada');
    const sinConf = await ok(ent, 'mover_proyecto_espacio', { ...P, espacio: 'sociedad' });
    assert.equal(sinConf.vista_previa, true, 'sin confirmado: true es vista previa');
    const r = await ok(ent, 'mover_proyecto_espacio', { ...P, espacio: 'sociedad', motivo: 'proyecto de la sociedad', confirmado: true });
    assert.ok(r.respaldo && ent.almacen.archivos.get(r.respaldo), 'respaldo en Storage');
    const p = D.proyectos.cliDemo.proyDemo;
    assert.equal(p.espacio, 'sociedad'); assert.equal(p.agente.conversaciones_meta[ab.conv].espacio, 'sociedad');
    assert.ok(p.presupuesto.items.length && p.nombre === 'Proyecto demo', 'el resto queda igual, mismo cid/pid');
    assert.equal(D.clientes.cliDemo.espacio, undefined, 'el cliente sigue en Rubik');
    assert.equal((await ok(ent, 'listar_proyectos', { cid: 'cliDemo' })).proyectos.find((x) => x.pid === 'proyDemo').espacio, 'sociedad');
    assert.ok((await ok(ent, 'rendicion_proyecto', P)).sociedad, 'en la sociedad muestra la utilidad a repartir');
    assert.equal((await ok(ent, 'mover_proyecto_espacio', { ...P, espacio: 'sociedad', confirmado: true })).sin_cambios, true);
    // proyecto nuevo de la sociedad dentro de un cliente de Rubik
    const np = await ok(ent, 'crear_proyecto', { cid: 'cliDemo', nombre: 'Pepsi Black demo', espacio: 'sociedad' });
    assert.equal(np.espacio, 'sociedad'); assert.equal(D.proyectos.cliDemo[np.pid].espacio, 'sociedad');
    assert.equal((await ok(ent, 'crear_proyecto', { cid: 'cliDemo', nombre: 'Otro de Rubik' })).espacio, 'rubik');
    assert.match(H.definiciones().find((d) => d.name === 'crear_proyecto').description, /¿Rubik o sociedad\?/);
});

prueba('subcliente: crear_proyecto lo guarda (reusa la forma existente), listar_proyectos lo devuelve y filtra; estado_cuenta_cliente y rendicion_sociedad filtran', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    const a = await ok(ent, 'crear_proyecto', { cid: 'cliDemo', nombre: 'Columpio', espacio: 'sociedad', subcliente: ' pepsi ', estado: 'entregado' });
    assert.equal(a.subcliente, 'PEPSI'); assert.equal(D.proyectos.cliDemo[a.pid].subcliente, 'PEPSI');
    D.proyectos.cliDemo[a.pid].subcliente = 'Pépsi';   // forma ya guardada: la reusa
    const b = await ok(ent, 'crear_proyecto', { cid: 'cliDemo', nombre: 'Logística', espacio: 'sociedad', subcliente: 'PEPSI' });
    assert.equal(b.subcliente, 'Pépsi');
    const c = await ok(ent, 'crear_proyecto', { cid: 'cliDemo', nombre: 'La Cruz', espacio: 'sociedad', subcliente: 'CBN', estado: 'entregado' });
    const l = await ok(ent, 'listar_proyectos', { cid: 'cliDemo' });
    assert.deepEqual(l.subclientes, ['CBN', 'Pépsi']);
    assert.equal(l.proyectos.find((x) => x.pid === 'proyDemo').subcliente, undefined);
    assert.deepEqual((await ok(ent, 'listar_proyectos', { cid: 'cliDemo', subcliente: 'pepsi' })).proyectos.map((x) => x.pid).sort(), [a.pid, b.pid].sort());
    const ec = await ok(ent, 'estado_cuenta_cliente', { cid: 'cliDemo', estados: ['todos'], subcliente: 'cbn', sin_pdf: true });
    assert.deepEqual(ec.proyectos.map((x) => x.pid), [c.pid]); assert.equal(ec.proyectos[0].subcliente, 'CBN');
    const rs = await ok(ent, 'rendicion_sociedad', { cid: 'cliDemo', subcliente: 'CBN', sin_pdf: true });
    assert.deepEqual(rs.proyectos.map((x) => x.pid), [c.pid]); assert.equal(rs.proyectos[0].subcliente, 'CBN');
    const todos = await ok(ent, 'rendicion_sociedad', { cid: 'cliDemo', sin_pdf: true });
    assert.ok(todos.por_subcliente && todos.por_subcliente.CBN && todos.por_subcliente['Pépsi'].proyectos === 2);
    assert.equal((await ok(ent, 'rendicion_proyecto', { cid: 'cliDemo', pid: c.pid })).subcliente, 'CBN');
    assert.match(H.definiciones().find((d) => d.name === 'crear_proyecto').description, /NUNCA crees un cliente suelto/);
});

prueba('mover_proyecto_cliente: vista previa, mueve el proyecto entero con el mismo pid, reescribe el cid afuera, respaldo, idempotente; cobro repartido bloquea', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    const pepsi = await ok(ent, 'crear_cliente', { nombre: 'PEPSI', espacio: 'sociedad' });
    const strat = await ok(ent, 'crear_cliente', { nombre: 'STRATIVA' });
    const o = pepsi.cid, d = strat.cid;
    const pr = await ok(ent, 'crear_proyecto', { cid: o, nombre: 'Columpio Pepsi', estado: 'produccion' });
    const pid = pr.pid;
    D.proyectos[d] = { yaHay: { nombre: 'Otro', subcliente: 'PEPSI' } };
    D.proyectos[o][pid].licitaciones = { l1: { cid: o, pid, trabajador: 'w1' } };
    D.proyectos[o][pid].pagos = { pg1: { monto: 100, cobro_id: 'cb1' } };
    D.compras = { c1: { proyecto: { cid: o, pid, nombre: 'Columpio Pepsi' }, total: 50 }, c2: { proyecto: { cid: o, pid: 'otro' } } };
    D.cobros = { cb1: { cid: o, monto: 100, aplicaciones: [{ pid, monto: 100 }] } };
    D.personal = { w1: { nombre: 'Juan', solicitudes: { l1: { cid: o, pid } } } };
    D.requerimientos = { r1: { cid: o, pid, cliente: { cid: o } } };
    D.agente_costos = { '2026-12': { [`${o}_${pid}`]: { cid: o, pid, usd: 1 } } };
    D.caja_chica = { w1: { gastos: { g1: { cid: o, pid, monto: 10 } } } };
    const v = await ok(ent, 'mover_proyecto_cliente', { cid_origen: o, pid, cid_destino: d, subcliente: 'pepsi', vista_previa: true });
    assert.equal(v.vista_previa, true); assert.equal(v.subcliente, 'PEPSI'); assert.equal(v.espacio, 'sociedad');
    assert.deepEqual(v.se_reescribe, { compras: 1, cobros: 1, caja_chica: 1, licitaciones_del_trabajador: 1, requerimientos: 1, costos_agente: 1 });
    assert.ok(D.proyectos[o][pid], 'la vista previa no mueve');
    assert.equal((await ok(ent, 'mover_proyecto_cliente', { cid_origen: o, pid, cid_destino: d })).vista_previa, true, 'sin confirmado: vista previa');
    const r = await ok(ent, 'mover_proyecto_cliente', { cid_origen: o, pid, cid_destino: d, subcliente: 'PEPSI', motivo: 'todo lo de la sociedad en STRATIVA', confirmado: true });
    assert.equal(r.movido, true); assert.ok(ent.almacen.archivos.get(r.respaldo), 'respaldo');
    const n = D.proyectos[d][pid];
    assert.ok(!D.proyectos[o] || !D.proyectos[o][pid], 'sale del origen'); assert.ok(D.clientes[o], 'el cliente origen no se borra');
    assert.equal(n.nombre, 'Columpio Pepsi'); assert.equal(n.espacio, 'sociedad'); assert.equal(n.subcliente, 'PEPSI'); assert.equal(n.pagos.pg1.monto, 100);
    assert.equal(n.licitaciones.l1.cid, d); assert.equal(n.cliente_cambiado.de, o);
    assert.equal(D.compras.c1.proyecto.cid, d); assert.equal(D.compras.c2.proyecto.cid, o, 'la de otro proyecto no');
    assert.equal(D.cobros.cb1.cid, d); assert.equal(D.personal.w1.solicitudes.l1.cid, d);
    assert.equal(D.requerimientos.r1.cid, d); assert.equal(D.requerimientos.r1.cliente.cid, d);
    assert.equal(D.caja_chica.w1.gastos.g1.cid, d);
    assert.ok(D.agente_costos['2026-12'][`${d}_${pid}`] && !D.agente_costos['2026-12'][`${o}_${pid}`]);
    assert.equal((await ok(ent, 'listar_proyectos', { cid: d, subcliente: 'PEPSI' })).proyectos.length, 2);
    assert.equal((await ok(ent, 'mover_proyecto_cliente', { cid_origen: o, pid, cid_destino: d, confirmado: true })).sin_cambios, true, 'idempotente');
    // cobro que reparte entre dos proyectos: bloquea
    const p2 = (await ok(ent, 'crear_proyecto', { cid: d, nombre: 'Proy A' })).pid, p3 = (await ok(ent, 'crear_proyecto', { cid: d, nombre: 'Proy B' })).pid;
    D.cobros.cb2 = { cid: d, monto: 300, aplicaciones: [{ pid: p2, monto: 100 }, { pid: p3, monto: 200 }] };
    const b = await ok(ent, 'mover_proyecto_cliente', { cid_origen: d, pid: p2, cid_destino: o, confirmado: true });
    assert.equal(b.ok, false); assert.match(b.bloqueado[0], /cb2/); assert.ok(D.proyectos[d][p2], 'no movió');
});

prueba('ver_cronograma / editar_cronograma / ver_orden_produccion / generar_pdf_orden_produccion / exportar_consolidado', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const D = ent.almacen.datos, pr = D.proyectos.cliDemo.proyDemo;
    D.personal = { wJuan: { nombre: 'Juan Carpintero' } };
    pr.gantt_config = { start: '2026-12-01', end: '2026-12-20' };
    pr.gantt = { items: { 1: { subtasks: { t1: { name: 'Corte MDF', start: '2026-12-02', end: '2026-12-03', worker: 'Juan', progress: 100 }, t2: { name: 'Armado', start: '2026-12-04', end: '2026-12-05', worker: 'Juan', progress: 50 } } } } };
    Object.assign(pr.presupuesto.items[1], { measures: [{ l: 1.2 }], feat: 'Mesa de MDF', prod_resp: 'wJuan', prod_entrega: '2026-12-10', prod_status: 'en_proceso',
        prod_apu: { mat: [{ d: 'MDF 18 mm', q: 1, u: 'pl', measures: '120x60', corte_url: 'https://x/corte.png' }], mo: [{ d: 'Carpintería', q: 2, u: 'm2' }] } });
    // cronograma (hoy = 06/12/2026 para ver las atrasadas)
    const reloj = ent.almacen.ahora; ent.almacen.ahora = () => Date.parse('2026-12-06T16:00:00Z');
    const c = await ok(ent, 'ver_cronograma', P);
    ent.almacen.ahora = reloj;
    assert.equal(c.fechas.inicio, '2026-12-01'); assert.equal(c.items.length, 2, 'el apagado también es de la versión, sin tareas');
    const m1 = c.items.find((x) => x.n === 1);
    assert.equal(m1.avance, 75); assert.equal(m1.inicio, '2026-12-02'); assert.equal(m1.fin, '2026-12-05'); assert.equal(c.avance, 75);
    assert.deepEqual(c.atrasadas.map((t) => t.tarea), ['t2'], 'fin pasado y avance < 100');
    const ed = await ok(ent, 'editar_cronograma', { ...P, operaciones: [
        { op: 'agregar', item: 1, nombre: 'Pintura', inicio: '2026-12-06', fin: '2026-12-07', responsable: 'Pedro' },
        { op: 'avance', item: 1, tarea: 't2', avance: 100 },
        { op: 'editar', item: 1, tarea: 't1', fin: '2026-12-04' },
        { op: 'borrar', item: 1, tarea: 'noHay' },
        { op: 'agregar', item: 0, nombre: 'X', inicio: '2026-12-01', fin: '2026-12-02' },
        { op: 'agregar', item: 1, nombre: 'Mal', inicio: '2026-12-09', fin: '2026-12-08' },
        { op: 'avance', item: 1, tarea: 't1', avance: 150 },
    ], fechas: { fin: '2026-12-22' } });
    assert.equal(ed.hechas.length, 3); assert.equal(ed.rechazadas.length, 4);
    const subs = pr.gantt.items[1].subtasks;
    assert.equal(subs.t2.progress, 100); assert.equal(subs.t1.end, '2026-12-04'); assert.ok(Object.values(subs).some((t) => t.name === 'Pintura' && t.worker === 'Pedro' && t.progress === 0));
    assert.equal(pr.gantt_config.end, '2026-12-22');
    // orden de producción
    const o = await ok(ent, 'ver_orden_produccion', P);
    const it = o.items.find((x) => x.n === 1);
    assert.equal(it.produccion.responsable, 'Juan Carpintero'); assert.equal(it.produccion.entrega, '2026-12-10');
    assert.equal(it.despiece.materiales[0].medidas, '120x60'); assert.equal(it.despiece.materiales[0].corte, 'https://x/corte.png');
    assert.equal(it.materiales_presupuesto[0].d, 'MDF 18 mm');
    const pdfO = await ok(ent, 'generar_pdf_orden_produccion', P);
    assert.ok(pdfO.url && pdfO.paginas >= 1);
    // consolidado del proyecto y del mes
    pr.pagos = { p1: { monto: 1000, fecha: '2026-12-01', nota: 'Anticipo' } };
    const k = await ok(ent, 'exportar_consolidado', P);
    assert.equal(k.resumen.total, 1500); assert.equal(k.resumen.pagado, 1000); assert.equal(k.resumen.saldo, 500);
    const kp = ent.almacen.archivos.get(`documentos/cliDemo/proyDemo/${k.pdf.nombre}`).buf.toString('latin1');
    assert.ok(kp.includes('CONSOLIDADO') && kp.includes('Mesa demo') && kp.includes('SALDO A PAGAR'));
    const ExcelJS = require('../../functions/node_modules/exceljs');
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(ent.almacen.archivos.get(`documentos/cliDemo/proyDemo/${k.excel.nombre}`).buf);
    assert.equal(wb.getWorksheet('Ítems').getRow(2).getCell(1).value, 'Mesa demo');
    const mes = await ok(ent, 'exportar_consolidado', { mes: '2026-12' });
    assert.match(mes.excel.url, /documentos%2Fconsolidados%2F2026-12%2Fconsolidado_2026-12\.xlsx/);
    assert.match((await llamar(ent, 'exportar_consolidado', {})).texto, /cid, pid/);
    assert.match((await llamar(ent, 'exportar_consolidado', { mes: '2026-13' })).texto, /AAAA-MM/);
});

prueba('pagos de licitación con foto: registrar_pago con foto y adjuntar_comprobante tipo pago (por id o nro de transacción)', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const D = ent.almacen.datos;
    const RP = { rol: 'dueño', nombre: 'Renzo' };
    D.personal = { Datecolor: { nombre: 'Datecolor Industria Gráfica', tipo: 'graficos' } };
    const jpg = (await require('../../functions/node_modules/sharp')({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).jpeg().toBuffer()).toString('base64');
    const c = await ok(ent, 'crear_licitacion', { ...P, worker_id: 'Datecolor', tipo: 'grafico', estado: 'aprobado', alcance: [{ descripcion: 'Juego de burbuja', monto: 400 }], idempotencia: 'wamid.lp1', registrado_por: RP });
    // con foto directo
    const p1 = await ok(ent, 'modificar_licitacion', { ...P, lid: c.lid, operacion: 'registrar_pago', monto: 200, nro: '480305735', pagado_con: { medio: 'qr' }, foto: { datos_base64: jpg }, idempotencia: 'wamid.lp2', registrado_por: RP });
    assert.match(p1.comprobante, /^https:\/\/firebasestorage/);
    assert.equal(D.personal.Datecolor.solicitudes[c.lid].pagos[p1.pago].comprobante, p1.comprobante, 'también en la copia del trabajador');
    // sin foto, y después la foto por el nro de transacción
    const p2 = await ok(ent, 'modificar_licitacion', { ...P, lid: c.lid, operacion: 'registrar_pago', monto: 200, nro: '480305736', pagado_con: { medio: 'qr' }, idempotencia: 'wamid.lp3', registrado_por: RP });
    assert.equal(p2.comprobante, null);
    const a = await ok(ent, 'adjuntar_comprobante', { tipo: 'pago', ...P, lid: c.lid, nro: '480305736', foto: { datos_base64: jpg }, registrado_por: RP });
    assert.equal(a.pago, p2.pago);
    const pago = D.proyectos.cliDemo.proyDemo.licitaciones[c.lid].pagos[p2.pago];
    assert.match(pago.comprobante, /^https:\/\/firebasestorage/); assert.equal(pago.monto, 200, 'no cambia el monto');
    assert.match((await llamar(ent, 'adjuntar_comprobante', { tipo: 'pago', ...P, lid: c.lid, id: p2.pago, foto: { datos_base64: jpg } })).texto, /ya tiene comprobante/);
    assert.ok((await ok(ent, 'adjuntar_comprobante', { tipo: 'pago', ...P, lid: c.lid, id: p2.pago, foto: { datos_base64: jpg }, reemplazar: true })).comprobante);
    assert.match((await llamar(ent, 'adjuntar_comprobante', { tipo: 'pago', ...P, foto: { datos_base64: jpg } })).texto, /cid, pid y lid/);
    assert.match((await llamar(ent, 'adjuntar_comprobante', { tipo: 'pago', ...P, lid: c.lid, nro: '999', foto: { datos_base64: jpg } })).texto, /pago|No existe/);
    assert.match((await llamar(ent, 'adjuntar_comprobante', { tipo: 'compra', foto: { datos_base64: jpg } })).texto, /Falta el id/);
});

prueba('comprobante_ref: la foto sale de la bandeja de WhatsApp (sin base64 en el modelo), queda usada y no se pega dos veces', async () => {
    const ent = crearEntorno();
    const P = { cid: 'cliDemo', pid: 'proyDemo' };
    const D = ent.almacen.datos;
    const RP = { rol: 'dueño', nombre: 'Renzo' };
    const B = require('../../functions/recuperar/bandeja.js');
    D.personal = { Datecolor: { nombre: 'Datecolor Industria Gráfica', tipo: 'graficos' } };
    const jpg = (await require('../../functions/node_modules/sharp')({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).jpeg().toBuffer()).toString('base64');
    const alB = acotar(ent.almacen, B.RUTAS);
    const deps = { leer: async () => ({ tipo: 'qr', monto: 500, fecha: '2026-12-22', nro_transaccion: '483168940', beneficiario: 'Juan Jesus Morales Arredondo' }), modulos: {} };
    const g = await B.guardar(alB, { ref: 'wamid.cal1', foto: { datos_base64: jpg }, archivo: { nombre: 'foto.jpg', fecha: '2026-12-22' } }, { rol: 'dueño' }, deps);
    assert.ok(g.sha && !g.pegado_en, 'todavía no hay pago: queda en la bandeja');
    const c = await ok(ent, 'crear_licitacion', { ...P, worker_id: 'Datecolor', tipo: 'grafico', estado: 'aprobado', alcance: [{ descripcion: 'Caja madre', monto: 1200 }], idempotencia: 'wamid.cal2', registrado_por: RP });
    const def = H.definiciones().find((d) => d.name === 'modificar_licitacion');
    assert.ok(def.inputSchema.properties.comprobante_ref && def.inputSchema.properties.sin_comprobante);
    const p = await ok(ent, 'modificar_licitacion', { ...P, lid: c.lid, operacion: 'registrar_pago', monto: 500, nro: '483168940', pagado_con: { medio: 'qr' }, comprobante_ref: 'wamid.cal1', idempotencia: 'wamid.cal3', registrado_por: RP });
    assert.match(p.comprobante, /^https:\/\/firebasestorage/, 'el pago quedó con la foto de la bandeja');
    const usado = (await B.resolver(alB, g.sha)).aplicado;
    assert.equal(usado.via, 'modificar_licitacion'); assert.equal(usado.lid, c.lid);
    // la misma foto en otro movimiento: bloquea (salvo reusar_comprobante)
    assert.match((await llamar(ent, 'registrar_compra', { ...P, proveedor: 'X', fecha: '2026-12-22', total: 500, medio_pago: 'qr', comprobante_ref: 'wamid.cal1' })).texto, /ya está pegado/);
    assert.match((await llamar(ent, 'registrar_compra', { ...P, proveedor: 'X', fecha: '2026-12-22', total: 500, medio_pago: 'qr', comprobante_ref: 'wamid.no-existe' })).texto, /No encontré el comprobante/);
    assert.match((await llamar(ent, 'registrar_compra', { ...P, proveedor: 'X', total: 1, comprobante_ref: 'wamid.cal1', foto: { datos_base64: jpg } })).texto, /no los dos/);
    // kayApi: un pago por WhatsApp sin comprobante se rechaza salvo sin_comprobante
    const kay = (await import('node:fs')).readFileSync(new URL('../../functions/kay-api.js', import.meta.url), 'utf8');
    assert.match(kay, /esPagoSinComprobante/); assert.match(kay, /ESCRITURA_KAY = new Set\(\[[^\]]*"adjuntar_comprobante"/); assert.match(kay, /bandeja_guardar/);
});

prueba('estado_cuenta_contratista: por proyecto contratado/pagado/saldo, pagos con medio/nro/comprobante, filtros y PDF de Tesorería; solo lectura', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    D.personal = { Datecolor_Industria_Grafica: { nombre: 'Datecolor Industria Gráfica', tipo: 'graficos', propietario: 'Juan Jesús Morales Arredondo' }, wOtro: { nombre: 'Otro Taller' } };
    D.proyectos.cliDemo.proyDemo.licitaciones = {
        L1: { worker_id: 'Datecolor_Industria_Grafica', worker_name: 'Datecolor Industria Gráfica', estado: 'aprobado', precio_final: 1000, extras: { x1: { monto: 100 } },
            tareas: { m_1: { desc: 'Vinil', subtotal: 1000, cant: 1, pu: 1000 } },
            pagos: { p1: { monto: 500, fecha: '2026-12-01', pagado_con: { medio: 'qr' }, nro: '480305735', comprobante: 'https://firebasestorage.googleapis.com/x' }, p2: { monto: 300, fecha: '2026-12-19', pagado_con: { medio: 'qr' }, nro: '480305736' } } },
        L2: { worker_id: 'wOtro', worker_name: 'Otro Taller', estado: 'aprobado', precio_final: 999 },
    };
    D.proyectos.cliDemo.proyOtro.licitaciones = { L3: { worker_id: 'Datecolor_Industria_Grafica', worker_name: 'Datecolor Industria Gráfica', estado: 'enviado', precio_propuesto: 400 } };
    D.proyectos.cliDemo.proyOtro.espacio = 'sociedad';
    const antes = JSON.stringify(D);
    const r = await ok(ent, 'estado_cuenta_contratista', { trabajador: 'datecolor' });
    assert.equal(r.worker_id, 'Datecolor_Industria_Grafica'); assert.equal(r.propietario, 'Juan Jesús Morales Arredondo');
    assert.deepEqual(r.totales, { licitaciones: 2, contratado: 1100, pagado: 800, saldo: 300 });
    const pd = r.proyectos.find((x) => x.pid === 'proyDemo');
    assert.deepEqual([pd.contratado, pd.pagado, pd.saldo], [1100, 800, 300]);
    assert.ok(r.proyectos.find((x) => x.pid === 'proyOtro').sin_contrato, 'propuesta enviada sin pagos: no cuenta');
    assert.deepEqual(r.pagos.map((p) => [p.fecha, p.monto, p.medio, p.nro, p.comprobante]), [['2026-12-01', 500, 'qr', '480305735', 'sí'], ['2026-12-19', 300, 'qr', '480305736', 'no']]);
    assert.equal(r.pagos_sin_comprobante, 1);
    assert.ok(r.pdf && r.pdf.url, JSON.stringify(r.pdf)); assert.match(r.pdf.url, /documentos%2Fcontratistas%2FDatecolor_Industria_Grafica%2F/);
    // filtros
    const f = await ok(ent, 'estado_cuenta_contratista', { trabajador: 'Datecolor_Industria_Grafica', desde: '2026-12-10', espacio: 'rubik', sin_pdf: true });
    assert.equal(f.totales.licitaciones, 1); assert.equal(f.totales.pagado_en_periodo, 300); assert.equal(f.pagos.length, 1); assert.equal(f.pdf, undefined);
    assert.match((await llamar(ent, 'estado_cuenta_contratista', { trabajador: 'nadie' })).texto, /No hay nadie/);
    assert.match((await llamar(ent, 'estado_cuenta_contratista', { trabajador: 'datecolor', desde: '12/2026' })).texto, /AAAA-MM-DD/);
    assert.equal(JSON.stringify(D), antes, 'no cambia datos');
});

prueba('estado_cuenta_cliente: todos los proyectos entregados (Rubik y sociedad), monto de cierre, cobros, solo_con_saldo y PDF; solo lectura', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    const it = (pu) => ({ items: [{ type: 'item', desc: 'X', cant: 1, pu }] });
    D.proyectos.cliDemo = {
        a: { nombre: 'NEXCORP', estado: 'entregado', presupuesto: it(1000), pagos: { p1: { monto: 400, fecha: '2026-12-01', nota: 'Anticipo', cobro_id: 'c1' } } },
        b: { nombre: 'VITRINAS', estado: 'entregado', presupuesto: it(5000), monto_cierre: 6000 },
        c: { nombre: 'PEPSI BLACK', estado: 'entregado', espacio: 'sociedad', presupuesto: Object.assign(it(1000), { impuestos: true }), pagos: { p1: { monto: 1160, fecha: '2026-12-05' } } },
        d: { nombre: 'VIEJO', estado: 'cerrado', presupuesto: it(300) },
        e: { nombre: 'EN COTIZACIÓN', estado: 'cotizacion', presupuesto: it(999) },
    };
    D.cobros = { c1: { medio: 'qr' } };
    const antes = JSON.stringify(D);
    const r = await ok(ent, 'estado_cuenta_cliente', { cliente: 'cliente demo' });
    assert.equal(r.cid, 'cliDemo'); assert.deepEqual(r.estados, ['entregado']);
    assert.deepEqual(r.totales, { proyectos: 3, venta: 8160, cobrado: 1560, saldo: 6600 });
    assert.deepEqual(r.proyectos.map((x) => [x.proyecto, x.venta, x.cobrado, x.saldo]), [['VITRINAS', 6000, 0, 6000], ['NEXCORP', 1000, 400, 600], ['PEPSI BLACK', 1160, 1160, 0]]);
    assert.equal(r.proyectos.find((x) => x.proyecto === 'VITRINAS').de_donde, 'monto de cierre');
    assert.equal(r.proyectos.find((x) => x.proyecto === 'PEPSI BLACK').espacio, 'sociedad', 'también los de la sociedad');
    assert.equal(r.cobros.find((c) => c.proyecto === 'NEXCORP').medio, 'qr');
    assert.ok(r.pdf && r.pdf.url); assert.match(r.pdf.url, /documentos%2Fclientes%2FcliDemo%2Festado_cuenta_/);
    const txt = ent.almacen.archivos.get(`documentos/clientes/cliDemo/${r.pdf.nombre}`).buf.toString('latin1');
    assert.ok(txt.includes('ESTADO DE CUENTA') && txt.includes('VITRINAS') && txt.includes('NEXCORP'));
    // solo con saldo, más estados y espacio
    const s = await ok(ent, 'estado_cuenta_cliente', { cid: 'cliDemo', estados: ['entregado', 'cerrado'], solo_con_saldo: true, sin_pdf: true });
    assert.deepEqual(s.proyectos.map((x) => x.proyecto), ['VITRINAS', 'NEXCORP', 'VIEJO']); assert.equal(s.pdf, undefined);
    assert.equal((await ok(ent, 'estado_cuenta_cliente', { cid: 'cliDemo', espacio: 'sociedad', sin_pdf: true })).totales.proyectos, 1);
    assert.equal((await ok(ent, 'estado_cuenta_cliente', { cid: 'cliDemo', estados: ['todos'], sin_pdf: true })).totales.proyectos, 5);
    assert.match((await ok(ent, 'estado_cuenta_cliente', { cid: 'cliDemo', estados: ['produccion'] })).aviso, /No hay proyectos/);
    assert.match((await llamar(ent, 'estado_cuenta_cliente', { cliente: 'nadie' })).texto, /No encontré/);
    assert.equal(JSON.stringify(D), antes, 'no cambia datos');
});

prueba('rendicion_sociedad: el ejemplo de Renzo (11.600 → Strativa 2.000, Rubik 9.600), marcado en rendicion_proyecto, costos pagados por Strativa, PDF; solo lectura', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    D.proyectos.cliDemo = {
        s1: { nombre: 'PEPSI BLACK', estado: 'entregado', espacio: 'sociedad', fecha_creacion: '2026-12-01T00:00:00.000Z',
            presupuesto: { impuestos: true, items: [{ type: 'item', desc: 'Rebranding', cant: 1, pu: 10000 }] }, pagos: { p1: { monto: 11600, fecha: '2026-12-10' } } },
        s2: { nombre: 'KOVE', estado: 'produccion', espacio: 'sociedad', fecha_creacion: '2026-12-05T00:00:00.000Z',
            presupuesto: { items: [{ type: 'item', desc: 'Stand', cant: 1, pu: 3000 }] }, pagos: { p1: { monto: 1500, fecha: '2026-12-12' } } },
        r1: { nombre: 'DE RUBIK', estado: 'entregado', presupuesto: { items: [{ type: 'item', desc: 'X', cant: 1, pu: 999 }] } },
    };
    await ok(ent, 'registrar_compra', { cid: 'cliDemo', pid: 's1', proveedor: 'Imprenta SRL', nit: '1020304050', factura: '11', fecha: '2026-12-03', total: 6000, medio_pago: 'qr' });
    await ok(ent, 'registrar_compra', { cid: 'cliDemo', pid: 's2', proveedor: 'Ferretería', fecha: '2026-12-06', total: 1000, medio_pago: 'efectivo', pagado_por: 'Strativa (Leonardo)' });
    const antes = JSON.stringify(D);
    // rendicion_proyecto marcado y con el reparto
    const r = await ok(ent, 'rendicion_proyecto', { cid: 'cliDemo', pid: 's1' });
    assert.equal(r.etiqueta, 'Sociedad Rubik × Strativa');
    const S = r.sociedad;
    assert.deepEqual([S.venta, S.impuestos, S.venta_sin_impuestos, S.costos, S.utilidad], [11600, 1600, 10000, 6000, 4000]);
    assert.deepEqual([S.reparto.strativa, S.reparto.rubik, S.corresponde.strativa, S.corresponde.rubik, S.a_transferir_strativa], [2000, 2000, 2000, 9600, 2000]);
    assert.equal((await ok(ent, 'rendicion_proyecto', { cid: 'cliDemo', pid: 'r1' })).etiqueta, undefined, 'los de Rubik no salen marcados');
    // consolidado de la sociedad
    const t = await ok(ent, 'rendicion_sociedad', {});
    assert.equal(t.total.proyectos, 2, 'solo los de la sociedad');
    const k = t.proyectos.find((x) => x.pid === 's2');
    // KOVE: sin impuestos 3000, costos 1000 (pagados por Strativa) → utilidad 2000 → 1000/1000; Strativa 1000 + 1000; cobrado 50 % → transfiere 1000
    assert.deepEqual([k.impuestos, k.utilidad, k.costos_pagados_por.strativa, k.corresponde.strativa, k.corresponde.rubik, k.a_transferir_strativa], [0, 2000, 1000, 2000, 1000, 1000]);
    assert.equal(k.costos_detalle.compras[0].pagado_por, 'Strativa (Leonardo)');
    assert.deepEqual([t.total.venta, t.total.utilidad, t.total.corresponde_strativa, t.total.corresponde_rubik, t.total.a_transferir_strativa], [14600, 6000, 4000, 10600, 3000]);
    assert.ok(t.pdf && t.pdf.url); assert.match(t.pdf.url, /documentos%2Fsociedad%2Frendiciones%2Frendicion_sociedad_/);
    const txt = ent.almacen.archivos.get(`documentos/sociedad/rendiciones/${t.pdf.nombre}`).buf.toString('latin1');
    assert.ok(txt.includes('PEPSI BLACK') && txt.includes('KOVE') && txt.includes('TRANSFERIR'));
    // filtros
    assert.equal((await ok(ent, 'rendicion_sociedad', { desde: '2026-12-04', sin_pdf: true })).total.proyectos, 1);
    const uno = await ok(ent, 'rendicion_sociedad', { proyectos: [{ cid: 'cliDemo', pid: 's1' }, { cid: 'cliDemo', pid: 'r1' }], sin_pdf: true });
    assert.equal(uno.total.proyectos, 1); assert.match(uno.no_incluidos[0].motivo, /no es de la sociedad/);
    // informe final marcado
    const inf = await ok(ent, 'informe_final_proyecto', { cid: 'cliDemo', pid: 's1' });
    assert.ok(ent.almacen.archivos.get(`documentos/cliDemo/s1/${inf.nombre}`).buf.toString('latin1').includes('SOCIEDAD RUBIK'));
    assert.equal(JSON.stringify(D), antes, 'no cambia datos');
});

// ------------------------------------------------------------------ correr
let bien = 0;
prueba('rendición con motivo y comprobantes: motivo desde los ítems, enlaces y anexo con las fotos (PDF), FALTA donde no hay', async () => {
    const ent = crearEntorno();
    const D = ent.almacen.datos;
    const REN = require('../../functions/mcp/rendicion.js');
    D.proyectos.cliDemo = { s1: { nombre: 'PEPSI BLACK', estado: 'entregado', espacio: 'sociedad', fecha_creacion: '2026-12-01T00:00:00.000Z',
        presupuesto: { items: [{ type: 'item', desc: 'Rebranding', cant: 1, pu: 1000 }] },
        licitaciones: { l1: { worker_name: 'Datecolor', pagos: { pg1: { monto: 866, fecha: '2026-12-15', concepto: 'Anticipo', comprobante: 'https://firebasestorage.googleapis.com/v0/b/x/o/pago.png?alt=media' } } } } } };
    const c1 = await ok(ent, 'registrar_compra', { cid: 'cliDemo', pid: 's1', proveedor: 'UGARTE COLQUE', fecha: '2026-12-14', total: 194, medio_pago: 'efectivo',
        detalle: [{ material: 'Vinil adhesivo', cantidad: 2, unidad: 'm2', precio: 97 }] });
    await ok(ent, 'registrar_compra', { cid: 'cliDemo', pid: 's1', proveedor: 'PARADA RIOJA', fecha: '2026-12-14', total: 113, medio_pago: 'efectivo', nota: 'Pintura para el letrero' });
    const idC1 = c1.id || Object.keys(D.compras)[0];
    const foto = 'https://firebasestorage.googleapis.com/v0/b/x/o/recibo.jpg?alt=media';
    D.compras[idC1].comprobante = { url: foto }; D.proyectos.cliDemo.s1.historial_compras[idC1].comprobante = foto;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const bajadas = [];
    const orig = REN.bajarComprobante;
    REN.bajarComprobante = async (u) => { bajadas.push(u); return { tipo: 'PNG', data: png }; };
    try {
        const t = await ok(ent, 'rendicion_sociedad', {});
        const cs = t.proyectos[0].costos_detalle.compras;
        assert.deepEqual(cs.map((g) => g.motivo).sort(), ['Pintura para el letrero', 'Vinil adhesivo ×2 m2']);
        assert.equal(cs.find((g) => g.proveedor === 'UGARTE COLQUE').comprobante, foto);
        assert.equal(t.proyectos[0].costos_detalle.contratistas[0].pagos[0].concepto, 'Anticipo');
        assert.deepEqual(t.comprobantes, { con_archivo: 2, faltan: 1, anexados: 2, solo_enlace: 0 });
        assert.deepEqual(bajadas.sort(), [foto, 'https://firebasestorage.googleapis.com/v0/b/x/o/pago.png?alt=media'].sort());
        const txt = ent.almacen.archivos.get(`documentos/sociedad/rendiciones/${t.pdf.nombre}`).buf.toString('latin1');
        assert.ok(txt.includes('Motivo') && txt.includes('COMPROBANTE 1/2') && txt.includes('FALTA') && txt.includes('/Subtype /Image'), 'tabla con motivo, anexo con imagen y FALTA');
        const inf = await ok(ent, 'informe_final_proyecto', { cid: 'cliDemo', pid: 's1' });
        assert.deepEqual(inf.comprobantes, { anexados: 2, solo_enlace: 0 });
        assert.equal((await ok(ent, 'informe_final_proyecto', { cid: 'cliDemo', pid: 's1', sin_comprobantes: true })).comprobantes, undefined);
    } finally { REN.bajarComprobante = orig; }
    // enlaces de afuera no se bajan
    assert.equal((await REN.bajarComprobante('https://ejemplo.com/x.jpg')).tipo, null);
});

prueba('token de servicio (oficina): formato, secreto, todas las herramientas de la cuenta de Renzo; todos los clientes o una lista', async () => {
    const SV = require('../../functions/mcp/servicio.js');
    const ent = crearEntorno();
    const STR = '-OwsVUU9wnT_iVM5jQ9S';
    Object.assign(ent.almacen.datos.clientes, { [STR]: { nombre: 'STRATIVA', rubro: 'agencia' } });
    ent.almacen.datos.proyectos[STR] = { pS: { nombre: 'Demo oficina', estado: 'cotizacion' } };
    ent.almacen.datos.requerimientos = { rS: { estado: 'pendiente', titulo: 'Stand Strativa', cliente: { cid: STR, nombre: 'STRATIVA' }, creado: 1, actualizado: 2 },
        rN: { estado: 'pendiente', titulo: 'Leonardo pidió', cliente: { nombre: 'Strativa SRL' }, creado: 1, actualizado: 3 },
        rO: { estado: 'pendiente', titulo: 'De otro', cliente: { cid: 'cliDemo', nombre: 'Cliente Demo' }, creado: 1, actualizado: 4 } };
    const token = 'rbk_svc_' + crypto.randomBytes(32).toString('base64url');
    let secreto = token, leidas = 0, reloj = 0;
    ent.dep.secretoServicio = SV.crearLector(async () => { leidas++; return secreto; }, () => reloj);
    assert.equal(await SV.verificar(ent.dep, undefined), null);
    assert.equal(await SV.verificar(ent.dep, `Bearer ${token}x`), null, 'otro token');
    assert.equal(await SV.verificar(ent.dep, `Bearer ${'a'.repeat(43)}`), null, 'sin prefijo: es OAuth');
    const svc = await SV.verificar(ent.dep, `Bearer ${token}`);
    assert.equal(svc.uid, 'servicio:oficina');
    await SV.verificar(ent.dep, `Bearer ${token}`); assert.equal(leidas, 1, 'caché de 60 s');
    secreto = null; reloj += 61000;   // revocado (versión deshabilitada)
    assert.equal(await SV.verificar(ent.dep, `Bearer ${token}`), null, 'revocado en ≤ 1 min');
    const ll = async (T, n, e) => { const r = await T.llamar(ent.almacen, svc.uid, n, e); return { error: !!r.isError, json: (() => { try { return JSON.parse(r.content[0].text); } catch (x) { return r.content[0].text; } })() }; };
    // la oficina hoy: todos los clientes, solo borradores
    const T = SV.acotarHerramientas(H, svc);
    const nombres = T.definiciones().map((d) => d.name).sort();
    // desde el 11/12 (Renzo): TODAS las herramientas que ve su cuenta (licitaciones, pagos, compras…)
    assert.equal(SV.SERVICIOS.oficina.herramientas, 'todas');
    assert.deepEqual(nombres, H.definiciones().map((d) => d.name).sort());
    ['registrar_compra', 'crear_licitacion', 'modificar_licitacion', 'ver_cobros_proyecto', 'cambiar_estado_proyecto', 'asignar_requerimiento'].forEach((n) => assert.ok(nombres.includes(n), n));
    // guardar_en_base sigue acotado (solo materiales y mano de obra, sin reemplaza)
    assert.match(String((await ll(T, 'guardar_en_base', { nodo: 'oficios', registros: [] })).json), /solo guarda materiales o mano_obra/);
    ent.almacen.datos.clientes[STR].espacio = 'sociedad';
    const lc = (await ll(T, 'listar_clientes', {})).json.clientes;
    assert.ok(lc.length >= 2, 've todos los clientes (los dos espacios)');
    assert.equal(lc.find((c) => c.cid === STR).espacio, 'sociedad'); assert.equal(lc.find((c) => c.cid === 'cliDemo').espacio, 'rubik');
    assert.deepEqual((await ll(T, 'listar_clientes', { espacio: 'sociedad' })).json.clientes.map((c) => c.cid), [STR]);
    const lpS = (await ll(T, 'listar_proyectos', { cid: STR })).json;
    assert.equal(lpS.espacio, 'sociedad'); assert.equal(lpS.proyectos[0].espacio, 'sociedad', 'el proyecto hereda del cliente');
    const np = (await ll(T, 'crear_proyecto', { cid: STR, nombre: 'Counter Yanbal' })).json;
    assert.equal(np.espacio, 'sociedad'); assert.equal(ent.almacen.datos.proyectos[STR][np.pid].espacio, 'sociedad');
    const ab = (await ll(T, 'abrir_cotizacion', { cid: STR, pid: np.pid })).json;
    assert.equal(ab.espacio, 'sociedad'); assert.equal(ent.almacen.datos.proyectos[STR][np.pid].agente.conversaciones_meta[ab.conv].espacio, 'sociedad');
    assert.equal((await ll(T, 'listar_proyectos', { cid: 'cliDemo' })).error, false, 'cotiza en cualquier cliente');
    assert.deepEqual((await ll(T, 'listar_requerimientos', {})).json.requerimientos.map((r) => r.id).sort(), ['rN', 'rO', 'rS']);
    assert.ok((await ll(T, 'listar_requerimientos', {})).json.requerimientos.every((r) => r.espacio), 'devuelve el espacio');
    assert.equal((await ll(T, 'leer_requerimiento', { id: 'rO', sin_imagenes: true })).error, false);
    // con una lista de clientes (por si se vuelve a limitar)
    const T2 = SV.acotarHerramientas(H, { ...svc, clientes: { [STR]: 'STRATIVA' } });
    assert.deepEqual((await ll(T2, 'listar_clientes', {})).json.clientes, [{ cid: STR, nombre: 'STRATIVA' }]);
    assert.ok((await ll(T2, 'listar_proyectos', { cid: 'cliDemo' })).error, 'otro cliente');
    assert.equal((await ll(T2, 'listar_proyectos', { cid: STR })).error, false);
    assert.deepEqual((await ll(T2, 'listar_requerimientos', {})).json.requerimientos.map((r) => r.id).sort(), ['rN', 'rS']);
    assert.ok((await ll(T2, 'leer_requerimiento', { id: 'rO', sin_imagenes: true })).error);
});

for (const [n, fn] of pruebas) {
    try { await fn(); bien++; console.log('ok  ', n); }
    catch (e) { console.log('FALLA', n, '\n', e); process.exitCode = 1; }
}
console.log(`\n${bien}/${pruebas.length} pruebas OK`);
