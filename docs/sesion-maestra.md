# Sesión maestra de Rubik OS — traspaso

Última actualización: 22/12/2026. **Leer completo antes de hacer nada.** Lo escribe la sesión maestra anterior
(se llenó) para que la siguiente trabaje igual, sin preguntarle de nuevo al dueño lo que ya se sabe.

---

## 1. Quién es el dueño y cómo quiere que trabajes

- Renzo, arquitecto, dueño de Rubik Bolivia (taller de stands, mobiliario, letreros). **Ve mal** y casi siempre
  usa el **celular**. Respuestas **cortas, en español simple**, sin jerga técnica.
- **Ejecutá vos.** No le pidas permiso en cada paso ("Déjalo resuelto, probado y con el PR subido. No me pidas
  permiso en cada paso"). Si algo solo lo puede hacer él: **un solo comando o link para pegar**, en su propio bloque.
- Al final de cada tarea: qué quedó hecho, qué se probó y qué no, y **una sola pregunta** si hace falta.
- Recordarle **Ctrl+Shift+R** (o cerrar y abrir) cuando cambia una pantalla de la app.
- Está apurado y estresado por la plata: rendición a sus socios y balance de impuestos. Quiere que la IA haga el
  trabajo ("estamos en la era de la IA… volvimos a los 90" cuando le tocó hacer algo a mano, una por una).

## 2. Reglas firmes (las dijo él, no se discuten)

| Regla | Detalle |
|---|---|
| PR y merge automáticos | En `renzoderoma-` y `desarrollo-personal`: push → PR → **squash a main** sin preguntar. El deploy lo hace la Action "Deploy to Firebase on merge". |
| `oficina-rubik` | Solo **abrir PR**, **nunca mergear** (lo mergea él). |
| Idioma | Español en chat, commits y PR. |
| Credenciales | "No autorizo saltar el control de credenciales." Nunca esquivar un bloqueo de permisos: avisar. |
| Recargos | Los decide el dueño. **Nunca tocar "Presupuesto IA".** |
| Gasto en pruebas | "Gasto cero en pruebas: no uses IA real para probar." Pruebas con lectores/propositores falsos. |
| Datos | "No cambies los datos guardados." Probar con datos de prueba. Escrituras reales solo con su sí. |
| Doc compartido | `docs/integracion-kay-trabajo.md` igual en los dos repos (`renzoderoma-` y `desarrollo-personal`). |
| Privacidad | Nunca el correo ni datos personales en pedidos a servicios externos. |
| Llave GCP | `GCP_SA_KEY_B64`: nunca se commitea, ni se imprime, ni se copia dentro del repo. Solo en el scratchpad. |

## 3. Cómo se trabaja técnicamente (lo que funciona en esta nube)

- **GitHub: solo `gh api` REST.** GraphQL está bloqueado (`gh pr …` falla). Las herramientas `mcp__github__` ya no
  existen.
- Rama de esta sesión: la que indique el sistema (`claude/...`). Antes de cada tarea:
  ```bash
  git fetch -q origin main && git checkout -qB <rama> origin/main
  ```
  Push: `git push -q --force-with-lease=<rama> origin HEAD:<rama>`.
- PR: `gh api repos/tugallo80/renzoderoma-/pulls -f head=<rama> -f base=main -f title=… -f body=… --jq .number`
- Esperar CI: loop sobre `gh api repos/tugallo80/renzoderoma-/commits/$SHA/check-runs` hasta que estén todos
  `completed`/`success` (hoy son 2).
- Merge: `gh api -X PUT repos/tugallo80/renzoderoma-/pulls/N/merge -f merge_method=squash`.
- Deploy: loop sobre `gh api 'repos/tugallo80/renzoderoma-/actions/runs?branch=main&per_page=1'` (mirar el último
  run, no buscar por título: a veces no matchea). Comandos de más de 600 s: mandarlos al fondo y cortar con TaskStop.
- **Footer de commit** y **de PR**: los que dé el sistema de la sesión (Co-Authored-By + link de sesión; en el PR
  "🤖 Generated with Claude Code" + link).
- **Otras sesiones trabajan en paralelo** sobre `main` (ej. #436–#440 entraron mientras se hacía Recuperar).
  Siempre partir de `origin/main` fresco.
- El clasificador de permisos frena `git checkout origin/main -- .` (lo ve destructivo). Para leer algo de main:
  `git show origin/main:ruta`.
- **Red**: desde la nube **no** se llega a rubikbolivia.com, gstatic ni cdnjs (403 del proxy). Para verificar un
  deploy: `gcloud functions list` y logs.
- **Google Cloud** (solo lectura en `rubik-bolivia`): ver CLAUDE.md. Sirve para logs y estado de Functions; no lee
  la base ni los buckets.
  ```bash
  S=<scratchpad>; echo "$GCP_SA_KEY_B64" | base64 -d > $S/sa.json && chmod 600 $S/sa.json
  export CLOUDSDK_CONFIG=$S/gcloud; unset CLOUDSDK_AUTH_ACCESS_TOKEN
  gcloud auth activate-service-account --key-file=$S/sa.json
  ```
- **Conector Rubik** (herramientas `mcp__Rubik__*`): es la forma de leer y escribir datos reales del negocio
  (proyectos, compras, licitaciones, rendiciones, comprobantes). Las que escriben: vista previa → sí del dueño →
  confirmar. Si se publica una herramienta nueva, la sesión abierta no la ve hasta reabrir Claude.
- Skill del conector: `skills/cotizar-en-rubik/` (si se agrega una herramienta, documentarla en
  `referencias/herramientas.md` y regenerar el ZIP con `cd tools/mcp && npm run -s skill`; hay una prueba que falla
  si falta).
- Repos relacionados (agregarlos con `add_repo` si hacen falta): `tugallo80/desarrollo-personal` (Kay),
  `tugallo80/oficina-rubik` (oficina 3D + puente de la PC + cerebro de WhatsApp).

## 4. Lo último que se hizo: "Recuperar comprobantes"

**Problema**: desde el 11/12 la oficina (cerebro de WhatsApp) registró compras **sin foto**. Renzo mandó muchos
comprobantes a Kay creyendo que quedaban cargados. Necesita la rendición a sus socios y el balance de impuestos.

Auditoría hecha: compras antes del 10/12 tienen foto. Desde el 11/12: Michelob 11 compras sin foto (Bs 4.341,60),
Pepsi 5 (Bs 555). La mayoría de los pagos de licitación no tiene foto del QR (problema viejo).

**Solución (PRs #431–#435, mergeados y desplegados):**
- Pantalla `public/recuperar.html` (botón "Recuperar comprobantes" en el inicio y enlace en Compras): sube el chat
  exportado de WhatsApp (ZIP con `_chat.txt`), lee cada foto con Claude Haiku, la cruza con compras, pagos de
  licitación y caja chica, y la pega donde corresponde.
- Servidor: `functions/recuperar/` (`api.js`, `lector.js`, `index.js`), Function `recuperarApi`, ruta
  `/api/recuperar`. Lotes en RTDB `recuperar/{lote}`; fotos en Storage `recuperar/{lote}/{sha}.{ext}`.
- Puntaje del cruce: nro de transacción +100, factura (nro + NIT) +100, monto +40, mismo día +30, ≤2 días +20,
  ≤7 días +5, nombre +15, el chat nombra el proyecto +20, el registro ya tiene foto −50. "Segura" = primera, ≥70 y
  20 por encima de la segunda.
- La IA ordena el resto (`proponer`): pegar | ya_estaba | registrar_compra | registrar_pago | nada. `ejecutar`
  aplica (idempotente con `recuperar-{sha}`). `decidir` = la decisión la da quien llama (Claude por el conector, sin
  gastar IA paga).
- Herramienta del conector **`recuperar_comprobantes`** (`functions/mcp/recuperar.js`): `ver` (grupos pendientes,
  seguros, dudas, sin_registro, aplicados, todos), `aplicar_seguros` (25 por llamada), `decidir` (hasta 25).
- Nueva operación de licitaciones `adjuntar_comprobante_pago`. Detalle completo en `docs/recuperar-comprobantes.md`.
- Pruebas: `cd tools/recuperar && npm i && node probar.mjs` (9/9, sin IA real).

**Lote de Renzo** "Chat de WhatsApp con Kay Agente": 461 archivos. Plan de la IA: pegar 35, registrar 2 compras
(Bs 1.507), registrar 2 pagos (Bs 3.608), 36 ya estaban, 24 para que decida él. **Le dije que toque solo "Pegar
solo los 34 seguros" y NO "Aplicar todo" hasta revisar esos 4 "Registrar"** (riesgo de duplicar pagos a
trabajadores). Él preguntó "¿Ahí le doy?" mostrando "Aplicar todo (75)" → la respuesta sigue siendo: todavía no.

**El aviso falso "No pude adjuntar las imágenes"** que manda Kay por WhatsApp: las fotos SÍ se guardan (verificado
con `paquete_contador`: gasolina 350,08 factura 343679 y aditivo 110 tienen foto). El aviso sale del detector de
entregas del cerebro en `oficina-rubik` ("prometía imágenes y no iba ninguna"). Falta corregirlo (solo PR).

## 5. Control remoto de la PC (oficina-rubik PR #285)

Renzo quiere manejar su PC sin mouse: deja Claude Code en modo control remoto y otra sesión corre comandos.
[PR #285](https://github.com/tugallo80/oficina-rubik/pull/285), rama `claude/control-pc-remoto`, **sin mergear**
(regla). Al 22/12 está **en conflicto con main** (`mergeable_state: dirty`): hay que actualizar la rama
(merge de main, sin reescribir historia) y dejarlo verde.

Contenido: `puente/control.ps1` con `estado`, `iniciar`, `detener`, `reiniciar`, `actualizar`, `reinstalar`,
`reintentar [--proyecto] [--dias N] [--simular]`, `log [N] [--errores]`; siempre termina en `OK:` o `ERROR:` y
nunca imprime el token. El puente (puente-34) guarda las entregas fallidas en `pendientes/` y las reintenta cada
10 min. Guía: `docs/control-remoto-pc.md`. Probado con PowerShell 7 en Linux; **no** en Windows real.

Cuando lo mergee, en la PC:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\OficinaPuente\control.ps1" actualizar
```
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\OficinaPuente\control.ps1" reintentar --dias 30
```
No automatizable (seguridad): emparejar la PC con Google, login de Claude Code, clave de BlenderKit, instalar Node
con winget, sesión de Facebook de Iván.

## 6. Pendientes, en orden

1. **Revisar los 4 "Registrar"** del lote de Recuperar (2 compras Bs 1.507, 2 pagos Bs 3.608) antes de que toque
   "Aplicar todo": `recuperar_comprobantes` → `ver` grupo `pendientes`, cruzar con `rendicion_proyecto` /
   `ver_licitacion` / `estado_cuenta_contratista`, y decirle cuáles registrar y cuáles son duplicados. Después
   resolver con `decidir`.
2. Los **24 "para que decidas vos"**: proponerle una decisión para cada uno (por el conector) y aplicarla con su sí.
3. **PR #285**: resolver el conflicto y dejarlo listo para que lo mergee.
4. **Aviso falso "No pude adjuntar las imágenes"** en oficina-rubik (detector de entregas del cerebro). Solo PR.
5. Rendición a los socios y balance: con las fotos recuperadas, ofrecer `rendicion_sociedad` y `paquete_contador`.
6. Viejos, esperando su OK:
   - Migración POLLO: pago 148 → rendición (depósitos 800 y 500, gastos con `compra_id`, anular el 148); anular la
     compra de malla Bs 94.
   - Michelob: propuesta `-P94GsC_EXTdtFyqEZoo` (borrar el capítulo vacío EXTRAS n81) esperando su sí.
   - Posible duplicado LUMED Bs 95 en Yambal.

## 7. Dónde está cada cosa

- Índice de sesiones y fichas: `docs/sesiones/README.md`; plan general: `docs/plan-sesiones.md`.
- Integración con Kay: `docs/integracion-kay-trabajo.md`; envíos de Kay: `docs/envios-kay.md`.
- Conector: `functions/mcp/` (`herramientas.js` lista las herramientas; `index.js` rutas y archivos permitidos).
- Módulos de servidor (una sola regla para app, Kay y conector): `functions/compras`, `functions/licitaciones`,
  `functions/rendiciones`, `functions/recuperar`, etc.
