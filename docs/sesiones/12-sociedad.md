# Sesión 12 · Sociedad Rubik × Strativa (01/12)

Strativa deja de ser un cliente y pasa a ser **socio**. La sociedad tiene su espacio dentro de Rubik OS, con **sus**
clientes (ej. Yanbal), proyectos, requerimientos y cotizaciones. El taller de Rubik produce para la sociedad igual que
para sus propios clientes: compras, licitaciones, producción, cobros y finanzas funcionan igual (no se movió ninguna ruta).

## El campo: `espacio`

`espacio` = `"rubik"` | `"sociedad"` en:

| Dónde | Ruta | Si falta |
|---|---|---|
| Cliente | `clientes/{cid}/espacio` | `rubik` |
| Proyecto | `proyectos/{cid}/{pid}/espacio` | el de su cliente |
| Requerimiento | `requerimientos/{id}/espacio` | el de su cliente (o el que se dé al crearlo) |
| Cotización | `proyectos/{cid}/{pid}/agente/conversaciones_meta/{conv}/espacio` | el de su proyecto |

Lógica común: `functions/sociedad/espacio.js` (`espacioDe`, `espacioProyecto`). Todo lo anterior sin campo es de Rubik.
Se graba al crear: `crear_cliente` (parámetro `espacio`), `crear_proyecto` (hereda del cliente), `abrir_cotizacion` y
`nueva_version` (heredan del proyecto), requerimientos `crear` (`espacio` o el del cliente; Kay lo da). El conector lo
devuelve en `listar_clientes` (con filtro `espacio`), `listar_proyectos`, `listar_cotizaciones`, `abrir_cotizacion`,
`listar_requerimientos` y `leer_requerimiento`.

## Accesos

- **Dueño** (lista blanca hub): ve todo, Rubik y la sociedad. Botón "Sociedad Rubik × Strativa" en el inicio.
- **Socios** (Leonardo, Sergio): `acceso/sociedad/{uid} = true`. Ven **solo** la sociedad, en `sociedad.html`, por
  `/api/sociedad` (no tienen hub: las reglas de la base no les abren nada y las APIs del hub los rechazan). Al entrar por
  login.html van directo a `sociedad.html`. El dueño les da o quita el acceso por correo desde esa misma pantalla
  (`agregar_socio`: si la cuenta no existe, se crea y el socio crea su contraseña con «¿Olvidaste tu contraseña?»).
  Por ahora los socios solo ven.

## `/api/sociedad` (`functions/sociedad/api.js`)

`quien` · `resumen` (dueño y socios) · `mover_cliente {cid, espacio, motivo?}` · `migrar_strativa` · `socios` ·
`agregar_socio {email}` · `quitar_socio {uid}` (solo dueño).

**Migración de STRATIVA** (`migrar_strativa`, botón en `sociedad.html`): guarda un respaldo completo en Storage
(`respaldos/sociedad/{fecha}-{cid}.json`: ficha del cliente, sus proyectos enteros y sus requerimientos) y después marca
`espacio: "sociedad"` en el cliente (más `es_socio: true`), cada proyecto, cada cotización y cada requerimiento suyo.
No borra ni mueve nada; es idempotente y reversible con `mover_cliente {espacio: "rubik"}`. Los proyectos de Strativa
quedan bajo la ficha STRATIVA (socio) dentro de la sociedad; pasarlos a un cliente final (Yanbal…) es otro paso.

## Contabilidad: preparada, no armada

La forma legal y financiera se decide después. Cada proyecto lleva su `espacio` y `finanzas.calcular` lo devuelve
(`proyecto.espacio`), así que los resultados propios de la sociedad salen sumando sus proyectos cuando se decida cómo.

## Kay y la oficina

- Kay: `requerimiento {accion: crear, espacio: "sociedad", …}` si el pedido viene de Leonardo, de Sergio o de un cliente
  de la sociedad; `cotizar_requerimiento` crea el cliente nuevo en el espacio del pedido.
- Oficina (`RUBIK_MCP_TOKEN`): ve los dos espacios y recibe el campo `espacio` (docs/conector-token-servicio.md).

Pruebas: `tools/sociedad` (5), `tools/mcp`, `tools/requerimientos`.
