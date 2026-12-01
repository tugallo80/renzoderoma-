# Sesión 12 · Módulo de socio "Sociedad Rubik × Strativa" (01/12, versión 2)

La sociedad **no es un cliente**: es un módulo de socio, un espacio propio que **empieza vacío** y tiene la misma
estructura que Rubik: clientes → proyectos → requerimientos, cotizaciones (APU completo), compras, cronograma,
producción, licitaciones y finanzas del proyecto. El taller de Rubik produce para la sociedad como para cualquier
cliente, con los costos a la vista dentro del módulo. **STRATIVA sigue siendo cliente de Rubik** (no se migra; si quedó
marcada por la primera versión, `sociedad.html` tiene "Devolver STRATIVA a Rubik", con respaldo).

## El campo: `espacio`

`espacio` = `"rubik"` | `"sociedad"` en `clientes/{cid}`, `proyectos/{cid}/{pid}`, `requerimientos/{id}` y en cada
cotización (`proyectos/{cid}/{pid}/agente/conversaciones_meta/{conv}`). Sin el campo = `rubik`. El proyecto hereda el de
su cliente y la cotización el de su proyecto; todo lo que cuelga de un proyecto (presupuesto/APU, compras, licitaciones,
cronograma, producción, pagos) es del espacio de su cliente. Lógica común: `functions/sociedad/espacio.js`.

## Roles y seguridad (la aplica el servidor)

| | Rubik | Sociedad |
|---|---|---|
| Dueño (`acceso/hub`) | todo | todo |
| Socio (`acceso/sociedad/{uid}`) | **nada** | todo: APU hasta el último insumo, recargos y utilidad, compras, cronograma, producción, licitaciones, facturas |

- **Reglas de la base** (`database.rules.json`, probadas en el emulador: `tools/probar-reglas`): el socio lista solo los
  clientes con `espacio: "sociedad"` (consulta `orderByChild('espacio').equalTo('sociedad')`), lee y escribe esos
  clientes y todo lo de sus proyectos, crea clientes solo dentro de la sociedad y no puede sacarlos. Lee la base de
  precios pero no la cambia. Personal, caja chica, ingresos, compras globales, cobros, requerimientos de Rubik, etc.:
  cerrado.
- **APIs** (`functions/sociedad/acceso.js`, `requireAuthModulo`): agente (cotizaciones), proyectos (finanzas, estado,
  monto de cierre), compras (registrar en un proyecto de la sociedad), licitaciones (todo lo del proyecto + lista de
  trabajadores) y requerimientos (los de la sociedad; los que crea un socio nacen ahí) aceptan al socio **solo** con esas
  acciones y **solo** sobre clientes de la sociedad. Lo global (balance mensual, gastos de funcionamiento, archivar,
  cobros, etc.) sigue solo para el dueño. El turno del agente también acepta socios en la sociedad.
- **Entrada**: los socios entran por `login.html` y van directo a `sociedad.html`. El dueño les da o quita el acceso por
  correo desde esa pantalla.

## Participantes y alcances (los registra el dueño en la app)

En `sociedad.html` → "Participantes del módulo", el dueño da acceso por correo y elige un **rol** o un acceso
**personalizado** (`functions/sociedad/participantes.js`). Se guarda en `acceso/sociedad/{uid}` =
`{activo, rol, nombre, email, alcances: {grupo: "ver" | "editar"}}` (el valor viejo `true` = socio).

| Rol | Alcances |
|---|---|
| Socio | todo, ve y edita |
| Operativo (taller) | ve clientes, datos del proyecto, diseños y requerimientos; edita el cronograma; **no ve costos** |
| Solo lectura | ve todo, no edita |
| Personalizado | cada grupo: no ve / ve / ve y edita |

Grupos: `clientes`, `proyecto` (nombre, estado), `presupuesto` (APU, recargos, utilidad; **la producción y las artes
viven dentro del presupuesto**, así que quien ve producción ve costos, hasta separarlas), `cotizaciones`, `cronograma`,
`compras`, `licitaciones`, `finanzas` (pagos, cobros, monto de cierre, resultados), `disenos`, `requerimientos`.
Lo hacen cumplir las reglas de la base (una regla por parte del proyecto) y las APIs (cada acción tiene su grupo y
nivel). Un cambio de alcance vale en ≤ 1 min (caché de las APIs).

## Base de precios y facturas de socios

La base es compartida y de solo lectura para los socios. Cuando un socio registra una compra/factura (`/api/compras`
`registrar`, o Kay con `registrado_por.rol = "socio"`): queda como **costo real** del proyecto (como cualquier compra) y
cada precio distinto genera una **propuesta** en `base_propuestas/{id}` (`estado: pendiente`). El dueño la aprueba o
rechaza en `sociedad.html` (`aprobar_propuesta` / `rechazar_propuesta`, con historial en `base_datos/historial_cambios`).
**Nada cambia la base sin su aprobación.**

## `/api/sociedad` (`functions/sociedad/api.js`)

Dueño y socios: `quien`, `resumen`, `crear_cliente {nombre, rubro?, wsp?, email?}`, `crear_proyecto {cid, nombre}`,
`resultados`, `propuestas`. Solo dueño: `aprobar_propuesta {id, precio?}`, `rechazar_propuesta {id, motivo?}`,
`mover_cliente {cid, espacio}` (con respaldo en Storage `respaldos/sociedad/`), `socios`, `agregar_socio {email}`,
`quitar_socio {uid}`.

## Contabilidad: preparada, sin fijar la forma legal

`resultados` suma, proyecto por proyecto de la sociedad, la misma fórmula de finanzas del taller (venta, cobrado,
costos contratados y pagados, utilidad esperada y con lo pagado = utilidad a repartir). El reparto, la forma legal y la
facturación se deciden después; no hay nada fijado.

## Kay y la oficina

- Kay: si el pedido viene de Leonardo, de Sergio o de un cliente de la sociedad → `requerimiento {accion: crear,
  espacio: "sociedad"}`; facturas de un socio → `registrar_compra` con `registrado_por.rol = "socio"` (propuestas de
  precio, no cambia la base). `crear_cliente` acepta `espacio`.
- Oficina (`RUBIK_MCP_TOKEN`): lee los dos espacios y recibe `espacio` en clientes, proyectos, cotizaciones y requerimientos.

## Pendiente (fase 2)

Adaptar las pantallas del hub que hoy leen nodos globales para que un socio las use sin errores (lista de clientes
`clientes.html` con la consulta por espacio, panel del proyecto, compras, licitaciones, gantt y producción) y probarlas
con una cuenta de socio real; inventario por proyecto.

Pruebas: `tools/sociedad` (7), `tools/probar-reglas` (229, emulador), `tools/compras` (13), `tools/mcp`, `tools/requerimientos`.
