# Herramientas del conector "Rubik"

Todas validan su entrada, solo tocan los nodos que les corresponden y devuelven JSON. Los errores vuelven con el motivo:
corregí y reintentá; si falta un dato, preguntalo.

## Clientes y proyectos
- **`listar_clientes`** `{texto?}` → `cid`, nombre, rubro.
- **`crear_cliente`** `{nombre, rubro?, wsp?, email?}` → si ya existe uno con ese nombre devuelve `ya_existe` y no crea nada.
  Solo con `forzar: true` si el dueño confirma que es otro. Logo, portada y PIN se cargan en la app.
- **`listar_proyectos`** `{cid, estado?, texto?}` → `pid`, nombre, estado (cotizacion, planificacion, produccion, entregado,
  cerrado), mes, ítems, total del presupuesto (sin impuestos ni descuento; lo apagado no suma).
- **`crear_proyecto`** `{cid, nombre, estado?="cotizacion", mes?="AAAA-MM", agencia?}` → no duplica (igual que clientes).
- **`ver_presupuesto`** `{cid, pid, item?}` → capítulos e ítems (n, id, cant, PU, total, apagado, del agente); con `item`
  (n o id), el APU con el origen de cada fila y las características.

## Requerimientos (lo que el dueño cargó en la app, sin IA)
- **`listar_requerimientos`** `{estado?="pendiente"|asignado|cotizado|descartado|todos, texto?}` → id, título, estado,
  cliente (`cid` o nombre nuevo), cuántos adjuntos de cada tipo, a qué proyecto está asignado.
- **`leer_requerimiento`** `{id, desde?, sin_imagenes?}` → descripción, cliente, adjuntos (fotos con `anotaciones`: cotas,
  marcas y notas en píxeles de la foto; 3D con piezas y tamaño; PDF con `paginas: {total, texto: [{p, texto}]}`; otros)
  **y las imágenes** (foto anotada o foto, vistas del 3D, **páginas de los PDF** a ~2000 px, legibles para las cotas) hasta
  ~300 KB por respuesta; si quedan, `imagenes.siguiente_desde`. Si un PDF dice `procesando` (recién cargado o viejo), sus
  páginas se están generando: volvé a llamar en un minuto. Asignado el requerimiento, la leyenda de cada página dice cómo
  citarla: `cota_plano:<adjunto del proyecto> p.<n>`.
- **`asignar_requerimiento`** `{id, cid, pid, conv, confirmacion: dueño:<id>, cotizado?}` → lo une a esta cotización: la
  descripción queda como contexto (no es origen) y fotos, PDF y 3D se copian a los adjuntos del proyecto
  (`adjuntos`: id nuevo y cómo citarlo). Repetirlo (aunque sea desde otra cotización del mismo proyecto) no copia de nuevo. Con `cotizado: true` lo marca cotizado.
- **`generar_render`** `{id, prompt, referencias?, base_render?, calidad?="normal"|"alta", aspecto?, tamano?="1K"|"2K"}` →
  render con Gemini (modelo fijo: normal = Nano Banana 2.1 ~US$0,03–0,05; alta = Nano Banana Pro ~US$0,13) desde las
  fotos originales del requerimiento (sin las cotas dibujadas); **devuelve la imagen** para que la revises (si tarda más
  de ~40 s, devuelve `{render, estado: "en_proceso"}`: pedila con `ver_render`). Para corregir,
  `base_render` + la corrección. Sin cotas ni textos inventados. Máximo 20 por requerimiento. Si la clave no tiene el
  modelo, da error (no usa otro).
- **`ver_render`** `{id, render?}` → la imagen de un render cuando está listo (o su estado: `en_proceso`, `error` con el
  motivo). Sin `render`, la lista de renders del requerimiento y cuál es la imagen del ítem.
- **`aprobar_render`** `{id, render, cid, pid, conv, item, confirmacion: dueño:<id>}` → el render pasa a `item.img` del
  presupuesto (PDF y producción); la imagen anterior queda en las del ítem. La aprobación tiene que ser posterior al render.
- **`poner_imagen_item`** `{cid, pid, conv?, item, url | datos_base64, nombre, origen: render_oficina|dueño, principal?}` →
  pone un render o foto PROPIA del dueño (Blender, de la oficina o su PC) como imagen del ítem. Con `conv`, ítem del
  borrador (id) y, si ya está aplicado, también del presupuesto; sin `conv`, ítem del presupuesto (n o id). Si el ítem no
  tiene imagen, queda como principal (PDF y producción); si ya tiene, como referencia (salvo `principal: true`). Nunca
  se borra ninguna (historial con origen). PNG/JPG/WEBP ≤ 15 MB, `url` https (firmada). No para renders de Gemini.
- **`poner_imagen_proyecto`** `{cid, pid, url | datos_base64, nombre, origen?}` → portada del proyecto; la anterior queda
  en el historial.

## Cotizar
- **`listar_cotizaciones`** `{cid, pid}` → las conversaciones del Agente IA del proyecto (de la app y de Claude): título, fecha,
  costo de la API, versión y total del borrador, si se aplicó, de qué versión salió (`basada_en`) y los ítems del presupuesto que
  aplicó cada una. `principal` es la primera del chat de la app (ahí están las cotizaciones viejas).
- **`abrir_cotizacion`** `{cid, pid, titulo?}` → `conv` nueva + contexto (normas, memoria, presupuesto actual) + adjuntos
  del proyecto. Con `{conv}` (también `"principal"`) o con `{item}` (n o id de un ítem del presupuesto que aplicó el agente)
  retoma la conversación que lo creó: borrador, últimos mensajes, `item_en_foco` e ítems que ya están en el presupuesto.
  **Una por chat.** Si el Agente IA de la app está trabajando en esa conversación, las herramientas que escriben esperan.
- **`registrar_mensaje_del_dueno`** `{cid, pid, conv, texto}` → `dueño:<id>`. Lo que dijo el dueño, textual. Queda en la
  conversación de la app.
- **`registrar_lectura_de_archivo`** `{cid, pid, conv, nombre, tipo: pdf|imagen, resumen}` → id del adjunto para
  `cota_plano:`. Resumen ≤ 3000 caracteres con renglones, cotas tal cual (con página), materiales y notas.
- **`buscar_base`** `{texto, nodo?, espesor_mm?, claves?, limite?}` → materiales, mano de obra, oficios, rendimientos y
  equivalencias con su origen `base:…`. Una búsqueda por cosa (en paralelo). Si no está, no lo inventes.
- **`medicion_3d`** `{cid, pid, adjunto, item?, piezas?}` → tabla de piezas (largo, ancho, espesor, m², ml, m³, material).
  Única fuente de medidas del 3D. Consultalo una vez.
- **`escala_3d`** `{cid, pid, conv, adjunto, medida_mm, eje | pieza+dimension, origen}` → calibra un 3D que no está a escala,
  solo con `cota_plano:` o `dueño:`.
- **`armar_borrador`** `{cid, pid, conv, operaciones[]}` → aplica en orden; devuelve aplicadas, rechazadas (con motivo) y el
  borrador con totales calculados. Operaciones:
  - `capitulo {nombre, id?}` (con el `id` de un capítulo que ya está en el presupuesto, aunque lo haya creado la app u otra
    conversación, lo **renombra** al aplicar; no crea otro)
  - `item {capitulo, desc, und?, cant?, cant_origen?, caracteristicas?, condicion?, grupo?, signo?, id?}` — `signo: "negativo"`
    = ítem de **crédito/descuento** que resta al total: el APU se arma en positivo, se aplican los recargos y el pu y el total
    salen negativos (`condicion: "credito"` es lo mismo). Apagado, alternativa o por confirmar: no resta.
  - `item_desde_3d {capitulo, adjunto, item3d | piezas[], desc?, caracteristicas?, materiales?: {"p1":"CLAVE"}, ruta?: "A"|"B", rendimiento?}`
    — el algoritmo de Importar 3D arma el APU (materiales por unidad, planchas, barras; mano de obra por receta = ruta A, o
    trato con el oficio = ruta B).
  - `fila {item, tipo: mat|mo|eq|sub, d, origen_q, q? | medida | geometria, clave? | p + origen_p, stock_q?, origen_stock?, cerrado?, oficio?, resta?, reemplaza?}`
    — `resta: true`: la fila resta dentro del ítem (q y p positivos; ej. el despegado o el transporte que se descuentan de un
    crédito), con los recargos de su tipo. Si las filas que restan dan vuelta el signo del ítem, queda con aviso SIGNO y no se aplica.
  - `confirmar_supuestos {item?, confirmacion: "dueño:<id>"}`
  - `quitar {item} | {item, tipo, fila} | {capitulo}`
  - `debajo_de` (en `item` / `item_desde_3d`): id de otro ítem (del borrador o del presupuesto) para que quede justo
    debajo (ej. las patas debajo de su bastidor). `mover {item, capitulo?, debajo_de?, posicion?}` reordena el borrador.
    Al aplicar, el presupuesto queda en el orden del borrador.
  - `recargos {cs, ind, util, origen, item?}` — **solo si el dueño da los porcentajes**. Con `item`, son los de ese ítem
    solo (respetá los ítems que el dueño dejó con recargos distintos: ver `ver_presupuesto {item}` → `recargos`).
  - En `item` también: `recargos: {cs?, ind?, util?, origen: "dueño:<id>"}` → recargos PROPIOS de ese ítem (lo que no
    das sale de los generales); `recargos: null` vuelve a los generales. Sin `dueño:` se rechaza. Al aplicar quedan en el
    APU del ítem del presupuesto (PDF y totales coinciden). Si el dueño puso recargos a mano en la app y el borrador no
    trae propios para ese ítem, se conservan los de la app (`recargos_conservados` en la respuesta): contáselo.
- **`ver_borrador`** `{cid, pid, conv, items?}` → totales, avisos; cada ítem dice sus recargos (propios o generales) y su
  pu; con `items` (ids), sus filas y características.
- **`calcular_recargo_para_precio`** `{cid, pid, conv?, item, precio_objetivo, por: m2|und, con_impuestos?, m2_por_unidad?}`
  → la utilidad (%) que lleva el ítem a ese precio con sus cs e ind actuales. **No aplica nada**: mostrásela al dueño y,
  si dice que sí, `armar_borrador` → item con `recargos: {util, origen: dueño:<id>}`.
- **`nueva_version`** `{cid, pid, conv, titulo, nota?, items_a_copiar?}` → crea una **versión** nueva del presupuesto (ej.
  "V2 – económica") como **borrador** (no suma ni sale en el PDF) y abre una conversación nueva con el borrador copiado.
  Devuelve la `conv` nueva: usala en el resto del chat. **No copia ítems por defecto** (`items_a_copiar: "ninguno"`): la
  versión se llena al aplicar el borrador, así no se duplican. `"todos"` copia la versión de trabajo; una lista de ítems
  (n o id) copia esos con sus capítulos. Si no está claro, preguntale al dueño qué ítems pasan.
- **`aplicar_al_presupuesto`** `{cid, pid, conv, confirmacion: "dueño:<id>", con_capitulos?}` → misma lógica del botón de la
  app: lo nuevo al final, lo ya aplicado se actualiza en su lugar sin reordenar (las licitaciones apuntan por posición),
  alternativas y "por confirmar" apagadas, supuestos sin confirmar no pasan. Deja una copia en `/respaldos_agente`.
  Con versiones, entra en la versión de esa conversación (la de `nueva_version`) o, si no tiene, en `version_id` o en la
  de trabajo. Nunca mueve un ítem de otra versión (si el borrador ya está aplicado en otra, avisa: usá `nueva_version`).
- **Versiones del presupuesto**: `ver_presupuesto` y `listar_proyectos` muestran cada versión (borrador, activa, aprobada,
  archivada) con su total. Suma, PDF, cliente, licitaciones, producción, compras y cronograma usan la **de trabajo**: la
  aprobada o, si no hay, la activa. `ver_presupuesto {version: <id>|"todas"}` (o `version_id`) muestra otra.
- **`activar_version`** `{cid, pid, conv, version_id, confirmacion: "dueño:<id>"}` → esa versión pasa a sumar (las otras quedan
  guardadas y apagadas). No se puede si ya hay una aprobada. Con respaldo previo.
- **`aprobar_version`** `{cid, pid, conv, version_id, confirmacion: "dueño:<id>", confirmado?}` → la aprueba y archiva las
  demás (no se borran). Si hay licitaciones, compras, cronograma o producción sobre la versión anterior, devuelve
  `requiere_confirmacion` con la lista y no cambia nada: mostrásela al dueño y, con su sí, repetí con `confirmado: true`
  (quedan marcadas con su versión original). Con respaldo previo.
- **`proponer_apagar_items`** `{cid, pid, items[], accion?: apagar|prender, motivo, version_id?}` → paso 1: no cambia nada, guarda una
  **propuesta** con la lista exacta y devuelve su id. Apagar = el ojo del presupuesto: no suma ni sale en el PDF, **no se borra**.
  Con `version_id` busca los ítems en esa versión aunque no sea la activa; `items: ["todos"]` = todos los de esa versión.
- **`proponer_ordenar`** `{cid, pid, movimientos[], motivo, version_id?}` → paso 1 para **ordenar** (como el botón "Mover"):
  ítem `{item, capitulo?, debajo_de?, arriba_de?, posicion?: inicio|fin}`, capítulo `{capitulo, debajo_de_capitulo |
  "inicio"}`. No cambia nada: devuelve el orden resultante con los n nuevos. Con el sí del dueño → `confirmar_propuesta`.
  Solo cambia el orden (no precios ni ids); licitaciones, cronograma y artes siguen apuntando al mismo ítem.
- **`proponer_renombrar_capitulo`** `{cid, pid, capitulo, nombre_nuevo, motivo?, version_id?}` → paso 1 para **renombrar**
  un capítulo del presupuesto (id, n o nombre actual; ej. "EXTRAS" → "PRE EVENTO DEL 17/12"). Con el sí → `confirmar_propuesta`.
- **`proponer_eliminar_items`** `{cid, pid, version_id, items[], motivo, con_sus_items?, confirmado_ataduras?}` → paso 1 para
  **borrar** (ej. duplicados): no cambia nada, devuelve la lista exacta (n, nombre, total), los capítulos que quedan vacíos
  (también se borran) y la propuesta. `items` acepta también el n o id de un **capítulo**: vacío (`vacio: true` en
  `ver_presupuesto`) se borra con la confirmación; con ítems devuelve la lista y el dueño decide: borrarlos con él
  (`con_sus_items: true`) o moverlos antes a otro capítulo (`proponer_ordenar`). Si un ítem tiene licitaciones, cronograma, producción o compras, no propone: devuelve esas
  ataduras; recomendá apagar y solo si el dueño insiste, repetí con `confirmado_ataduras: true`.
- **`confirmar_eliminacion`** `{cid, pid, conv, propuesta, confirmacion: "dueño:<id>"}` → paso 2: solo con el sí del dueño
  registrado **después**. Respaldo en `/respaldos_agente`; borra dejando el lugar vacío (nada se corre de posición).
- **`confirmar_propuesta`** `{cid, pid, conv, propuesta, confirmacion: "dueño:<id>", version_id?}` → paso 2: solo con la respuesta del dueño
  registrada **después** de la propuesta. Verifica que el presupuesto no haya cambiado, guarda respaldo y avisa en la app.
- **`guardar_en_base`** `{cid, pid, conv, nodo, clave, datos, confirmacion, reemplaza?}` → material, mano de obra, oficio,
  rendimiento o receta nuevos o corregidos, con historial. Solo con la confirmación del dueño.
  **Actualizar precios de un proveedor:** usá la clave tal cual la da `buscar_base` (con espacios si los tiene): se
  actualiza ese registro, no se crea otro. El precio nuevo reemplaza al anterior: si el mismo producto está repetido
  con otras claves (la respuesta los trae en `posibles_repetidos`), mostráselos al dueño y, con su sí, pasalos en
  `reemplaza` para borrarlos (quedan en el historial). Nunca dejes dos registros del mismo producto con precios distintos.
- **`borrar_de_base`** `{cid, pid, conv, nodo: materiales|mano_obra, claves, motivo, confirmacion: dueño:<id>}` → da de BAJA lo que
  no tiene reemplazo real (inventado o que ya no existe). Para repetidos del mismo producto, `guardar_en_base` con `reemplaza`.
  Solo con el OK explícito del dueño; cada registro queda completo en el historial.
- **`memoria`** `{accion: anotar|leer, tipo: nota|norma, texto?}` → notas del dueño y normas del taller, compartidas entre
  proyectos (las mismas del Agente IA de la app). Borrar: en la app (⚙).
- **`prueba_imagen`** `{peso_kb?}` → solo para probar el conector cuando el dueño lo pida: devuelve una imagen de
  prueba con un número de 4 cifras y una esquina de cada color. Decile el número y los colores que ves; si no ves la
  imagen, decilo tal cual (no adivines).

## Condiciones y PDF del presupuesto
- **`cambiar_impuestos`** `{cid, pid, impuestos: true|false}` → el switch "Impuestos" de la app: IVA 13% + IT 3% sobre
  (subtotal − descuento); no hay otras opciones. SOLO si el dueño lo pidió. Devuelve los totales como la app.
- **`cambiar_entrega`** `{cid, pid, entrega}` → la casilla "Entrega" (plazo "15 días hábiles" o fecha): sale en el PDF.
  Solo lo que dijo el dueño; `""` la borra. Se lee en `ver_presupuesto` (`entrega`).
- **`paquete_contador`** `{mes: "AAAA-MM"} | {desde, hasta}` (hasta 12 meses), `incluir?: ambos|excel|pdf`, `forzar?: true` (lo rearma aunque nada haya cambiado) → lo que pide el
  contador para Impuestos: **Excel** del Registro de Compras y Ventas (Resumen, Compras_SIAT, Ventas_SIAT, Detalle con enlace a
  cada factura, Observaciones) y **PDF** con el resumen IVA/IT, un índice de todas las facturas con la página de cada una, los
  libros y las facturas (las que vinieron en PDF, con sus páginas originales; las que no se pudieron incluir, en observaciones). Devuelve totales,
  observaciones (sin código de autorización, NIT incompleto, sin foto, repetidas) y los enlaces. No cambia datos. Contale las
  observaciones al dueño antes de que lo mande. Si tarda y se corta, repetí el mismo pedido.
- **`generar_pdf_presupuesto`** `{cid, pid, modo?: normal|impuestos_por_item, version?: "v2"|"2"}` → el PDF del cliente, igual al
  botón de la app → `{nombre, url, bytes, paginas, version}` (enlace https de descarga; vale hasta que se genere otro PDF del
  proyecto). Sin `version`, la de trabajo; con `version`, el PDF de ESA versión SIN activarla ni cambiar totales (no hace
  falta `activar_version` para sacar un PDF).

## Cobros y saldos (solo lectura)
- **`ver_cobros_proyecto`** `{cid, pid}` → venta (presupuesto de la versión de trabajo con y sin impuestos, monto de
  cierre, extras), cobrado, `saldo_por_cobrar`, los pagos del cliente (fecha, monto, medio, nota), lo facturado en
  Tesorería, las compras a proveedores y lo contratado/pagado a contratistas. Misma fórmula que el panel del proyecto.
- **`ver_saldos`** `{cid?}` → saldo por cobrar de cada proyecto contratado de un cliente (o de todos), de mayor a menor.

## Compras y gastos
- **`registrar_compra`** `{cid?, pid?, proveedor, nit, factura, cuf?, fecha, total, detalle?: [{material, cantidad, unidad, precio}],
  nota?, medio_pago, pagado_por?, a_nombre_de?, categoria?, idempotencia?, foto?}` → anota una compra o gasto con la misma regla que
  la app y Kay: egreso, gasto del proyecto (con cid/pid), crédito fiscal si tiene número de factura, proveedor y precios.
  Solo con lo que dice la factura o el dueño. La misma factura no se carga dos veces (`repetida`). Sin proyecto, pasá
  `categoria` (gasto de funcionamiento). Anular: desde la app (Tesorería). Sin `foto` queda sin comprobante: avisale al dueño.
- **`adjuntar_comprobante`** `{tipo: compra|deposito|devolucion|gasto|pago, id, worker_id?, cid?, pid?, lid?, nro?, foto, reemplazar?}` (pago = de mano de obra de una licitación: cid, pid, lid y el id del pago o su nro de transacción) → pega la foto (o PDF)
  que faltaba a una compra (`id` = compra_id, de `rendicion_proyecto`) o a un movimiento de la rendición (`worker_id` e `id`, de
  `ver_rendicion` → `sin_comprobante`). No pisa una foto que ya está salvo `reemplazar: true`. En la app: botón "Comprobante".
- **`recuperar_comprobantes`** — las fotos de un chat de WhatsApp que el dueño subió en la app (Recuperar comprobantes), ya
  leídas y cruzadas. `{accion: "ver"}` lista los lotes; `{accion: "ver", lote, grupo?: pendientes|seguros|dudas|sin_registro|aplicados,
  contexto?: true}` muestra cada foto con lo leído y sus candidatos (y los proyectos y licitaciones para decidir).
  `{accion: "aplicar_seguros", lote}` pega los seguros y las propuestas guardadas (de a 25: repetir hasta `quedan: 0`).
  `{accion: "decidir", lote, decisiones: [{sha, accion: pegar {destino} | ya_estaba {destino} | registrar_compra {cid, pid | categoria,
  proveedor, nota} | registrar_pago {cid, pid, lid, concepto} | descartar}]}`. Escribe: con el sí del dueño. Ante la duda, no decidas.

## Rendición e informe final
- **`rendicion_proyecto`** `{cid, pid}` → SOLO LECTURA: presupuesto de la versión de trabajo (venta, costo sin utilidad,
  margen) contra el costo real (compras, caja chica, supervisores, mano de obra contratada y pagada), margen real, cobros y
  saldo, cada gasto con su comprobante (factura/recibo, nro, NIT, crédito fiscal, enlace) y los faltantes (sin
  comprobante, contratos con saldo, caja chica por aprobar, saldo por cobrar).
- **`informe_final_proyecto`** `{cid, pid}` → el mismo informe en PDF (enlace de descarga).

## Rendición de la sociedad
- **`rendicion_sociedad`** `{cid? | cliente?, pid? | proyectos?, desde?, hasta?, sin_pdf?}` → SOLO LECTURA, proyectos del espacio
  sociedad: impuestos (IVA 13% + IT 3%) enteros para Rubik, utilidad = venta sin impuestos − costos, 50/50 Strativa/Rubik, lo
  que le corresponde a cada uno, cobrado, saldo y lo que hay que transferir a Strativa, con el detalle de costos y PDF.
  `rendicion_proyecto` e `informe_final_proyecto` también lo muestran para un proyecto de la sociedad (marcado).

## Espacios (Rubik o sociedad)
- Si el pedido viene de Strativa, Leonardo o Sergio, o la marca es de la Sociedad Rubik × Strativa, el cliente o proyecto
  nuevo va en el espacio `sociedad` (`crear_cliente`/`crear_proyecto` con `espacio`); si no está claro, preguntá en una
  línea «¿Rubik o sociedad?» antes de crear.
- **`mover_proyecto_espacio`** `{cid, pid, espacio, motivo?, vista_previa?, confirmado?}` → pasa un proyecto a la sociedad (o
  a Rubik) sin cambiarlo de cliente ni de id, con respaldo. Primero `vista_previa: true`; con el sí del dueño, `confirmado: true`.
- **Sociedad = cliente STRATIVA + subcliente**: proyecto nuevo de la sociedad → `crear_proyecto` en STRATIVA con
  `subcliente` = la marca (PEPSI, CBN…; `listar_proyectos` devuelve los `subclientes` que ya hay). Nunca un cliente suelto en sociedad.
  `listar_proyectos`, `estado_cuenta_cliente` y `rendicion_sociedad` filtran por `subcliente`.
- **`mover_proyecto_cliente`** `{cid_origen, pid, cid_destino, subcliente?, motivo?, vista_previa?, confirmado?}` → pasa un
  proyecto entero a otro cliente (mismo pid; reescribe el cid en compras, cobros, caja chica, licitaciones, requerimientos…),
  con respaldo; el cliente origen no se borra. Si un cobro reparte entre varios proyectos, bloquea. Primero `vista_previa: true`.

## Cronograma, producción y consolidado
- **`ver_cronograma`** `{cid, pid}` → tareas por ítem (n) con inicio, fin, responsable y avance; atrasadas. Versión de trabajo.
- **`editar_cronograma`** `{cid, pid, operaciones: [{op: agregar|editar|avance|borrar, item, tarea?, nombre?, inicio?, fin?,
  responsable?, avance?}], fechas?}` → como la pantalla Gantt. Solo lo que diga el dueño o el responsable.
- **`ver_orden_produccion`** `{cid, pid}` → ítems con características, medidas, materiales, despiece (prod_apu), responsable,
  entrega y estado. **`generar_pdf_orden_produccion`** `{cid, pid, modo?}` → el PDF de Producción de la app.
- **`exportar_consolidado`** `{cid, pid}` → consolidado del proyecto (ítems, totales, pagos, saldo) en PDF + Excel; `{mes}` →
  balance del mes en Excel.

## Clientes: estado de cuenta
- **`estado_cuenta_cliente`** `{cid | cliente, estados?: [entregado (por defecto), cerrado, produccion… | todos], desde?, hasta?,
  espacio?, solo_con_saldo?, sin_pdf?}` → SOLO LECTURA, la fórmula de Tesorería → Cobros en TODOS los proyectos del cliente
  (Rubik y sociedad): venta, cobrado, saldo y cada cobro, total y PDF. Usalo en vez de armarlo a mano.

## Contratistas
- **`estado_cuenta_contratista`** `{trabajador, desde?, hasta?, espacio?, sin_pdf?}` → SOLO LECTURA: por proyecto lo contratado,
  pagado y el saldo, cada pago (fecha, monto, medio, nro, comprobante sí/no) y el PDF de Tesorería → Contratistas. Usalo en
  vez de juntar licitaciones a mano.

## Ejemplo corto

```
listar_clientes {texto:"paceña"} → cid
listar_proyectos {cid} → pid
abrir_cotizacion {cid, pid, titulo:"Trofeo"} → conv
registrar_mensaje_del_dueno {…, texto:"son 3 trofeos de 45 cm de alto, base de MDF negro"} → dueño:-N1
buscar_base {texto:"mdf negro"} · buscar_base {texto:"acrilico"}
(preguntas, una ronda) → respuesta → registrar_mensaje_del_dueno → dueño:-N2
armar_borrador {…, operaciones:[capitulo, item {desc:"Trofeo", cant:3, cant_origen:"dueño:-N1", caracteristicas:[…]}, fila…, fila…]}
"aplicalo" → registrar_mensaje_del_dueno → dueño:-N3 → aplicar_al_presupuesto {…, confirmacion:"dueño:-N3"}
```

## Operar los proyectos (licitaciones)

Las mismas operaciones de servidor que usan las pantallas: dejan historial (antes → después, quién, motivo) y son
idempotentes. **Antes de cada cambio, decile al dueño qué vas a hacer y esperá su sí.**
- **`listar_licitaciones`** `{cid, pid}` o `{texto}` (nombre del trabajador, en todos los proyectos) → trabajador, estado,
  contrato, extras, pagado y saldo de cada licitación.
- **`ver_licitacion`** `{cid, pid, lid}` → ítems (tareas con su clave, cantidad, precio y subtotal), extras y pagos (clave,
  fecha, monto, tipo, medio, nro) de una licitación.
- **`modificar_licitacion`** `{cid, pid, lid, operacion, idempotencia, registrado_por: {rol, nombre}, …}` → ítems: `agregar_items`
  `{alcance}` (cada renglón puede llevar `detalle`: descripción larga para la ficha del PDF), `cambiar_item` `{tarea, monto, detalle?, item?}` (`item` vincula un trabajo suelto a un ítem del presupuesto para que salga con su ficha de Producción), `quitar_item` `{tarea, motivo}` (el contrato se ajusta por diferencia; sumar trabajo
  como ítem, no como extra); `anular_extra` `{extra, motivo}`;
  `cambiar_monto` (aprobada: precio final; si no, el propuesto), `cambiar_contratista`, `aprobar`, `contra_oferta`,
  `terminar`, `registrar_pago` (pago, adelanto o descuento por compra; `pagado_con` caja chica, QR…; `nro` de transacción o
  comprobante: si ya existe un pago con ese nro no lo repite), `completar_pago` `{pago, nro?, tipo?, pagado_con?, concepto?}`
  (completa datos de un pago ya cargado), `anular_pago`, `agregar_extra`, `anular` (con motivo; la copia queda en el
  historial). No toca `gasto_total`. **La licitación es SOLO mano de obra**: la plata para compras va en la rendición.

## Trabajadores: rendición de compras y liquidación

Dos cuentas separadas por trabajador y proyecto: el **contrato de mano de obra** (licitación) y la **rendición de compras**
(fondos que se le dan para comprar y los gastos que rinde). Todas las escrituras: primero sin `confirmar` → `vista_previa` +
`firma`; le mostrás eso al dueño, y con su sí repetís con `confirmar: true`, la misma `firma`, `confirmacion` (lo que dijo),
`registrado_por` e `idempotencia`. El `nro` de comprobante o transacción evita cargar dos veces lo mismo.
- **`ver_rendicion`** `{worker_id | telefono, cid, pid}` → fondos, devoluciones y gastos (con estado), saldo
  "a favor de Rubik" (el trabajador devuelve) o "a favor del trabajador" (Rubik le debe) y `sin_comprobante` (lo que falta
  respaldar con foto: pedíselo al dueño y pegalo con `adjuntar_comprobante`).
- **`registrar_fondo_rendicion`** `{worker_id, cid, pid, tipo: entrega|devolucion, monto, fecha?, medio?, nro?,
  concepto?, foto?, …}` → plata entregada para compras o devuelta por el trabajador.
- **`registrar_gasto_rendicion`** `{worker_id, cid, pid, monto, concepto, proveedor?, fecha?, factura?, nro?,
  item?, compra_id?, foto?, …}` → gasto rendido; `item` lo vincula a un ítem del presupuesto y `compra_id` a una compra del
  proyecto (no se cuenta dos veces en el costo). Con `compra_id` y sin `monto`, monto, fecha, proveedor y foto salen de la compra
  (así se rinden las compras que el trabajador hizo con la plata entregada). Kay usa estas mismas al recibir un comprobante por WhatsApp.
- **`ver_liquidacion`** `{worker_id, cid, pid, pdf?, lid?}` → saldo de mano de obra ± saldo de la rendición =
  **neto a pagar**, con el detalle de las dos cuentas. Con `pdf: true` devuelve el link del PDF para mandarle.
- **`pagar_liquidacion`** `{worker_id, cid, pid, lid?, monto, fecha?, medio?, nro?, …}` → reparte un pago: una
  parte cierra la rendición y el resto va como pago de mano de obra.
- **`pasar_pago_a_rendicion`** `{cid, pid, lid, pago, motivo, …}` → corrige un pago que se cargó en la licitación pero era
  plata para compras: lo anula ahí (con motivo) y lo carga como fondo de la rendición. El neto no cambia.
- **`buscar_trabajador`** `{texto}` → `worker_id`, nombre, tipo y especialidad de trabajadores y proveedores de la base
  (ej. una imprenta). Para `crear_licitacion` o `cambiar_contratista`.
- **`registrar_trabajador`** `{nombre, tipo: graficos|externo|empresa|interno|supervisor, especialidad?, telefono?, actualizar?,
  idempotencia, registrado_por}` → alta en Personal (sin sueldo), para poder licitarle. Con el sí del dueño. `buscar_trabajador`
  avisa si alguien está solo en Proveedores (ahí no sirve para licitar).
- **`editar_trabajador`** `{worker_id | trabajador, propietario?, nombre?, tipo?, especialidad?, telefono?, empresa?, nit?,
  email?, direccion?, nota?, idempotencia, registrado_por}` → edita la ficha de Personal (ej. el propietario de una imprenta).
  Solo los datos que pasás; `""` borra uno. La clave no cambia y no toca el sueldo. Solo lo que dijo el dueño.
- **`crear_licitacion`** `{cid, pid, worker_id | trabajador, alcance: [{item?, descripcion?, cant?, und?, monto}], tipo?, estado?,
  idempotencia, registrado_por}` → encarga trabajo a alguien de la base, como la pantalla de Licitaciones. `item` es el índice
  del ítem del presupuesto (`ver_presupuesto`); sin ítem, el renglón es libre. El total es la suma de los montos. `estado`:
  `enviado` (propuesta, por defecto) o `aprobado` (adjudicación directa). `tipo`: `mano_de_obra`, `grafico`, `llave_en_mano`,
  `supervision`. Con el sí del dueño.
- **`cambiar_estado_proyecto`** `{cid, pid, estado, motivo?, idempotencia, registrado_por}` → cambia la etapa (requerimiento,
  cotizacion, propuesta_enviada, negociando, contrato_firmado, planificacion, produccion, entregado, cerrado, cancelado) con
  historial antes → después. Con el sí del dueño.
- **`cambiar_monto_cierre`** `{cid, pid, monto | quitar: true, motivo?, idempotencia, registrado_por}` → fija el monto de venta
  cerrado con el cliente (reemplaza al presupuesto en las finanzas; los extras del cliente se suman aparte), con historial. Con el sí del dueño.
- **`enviar_por_whatsapp`** `{numero, mensaje, archivo_url?, confirmado_por, confirmacion, pedido_por?, idempotencia}` y
  **`enviar_por_mail`** `{correo, asunto, mensaje, archivo_url?, confirmado_por, confirmacion, pedido_por?, idempotencia}` → Kay lo
  envía desde su número o su correo. **Antes, confirmá con el dueño** (destino, mensaje y archivo) y pasá quién dijo que sí y
  qué dijo. Archivo solo `gs://rubik-bolivia-oficina/…`. Queda registrado y hay un límite de envíos por hora.

## Comprobantes: bandeja de WhatsApp
- Las fotos y PDF que el dueño le manda a Kay quedan en la **bandeja** (`recuperar_comprobantes` lote `bandeja_whatsapp`), ya leídas.
- `registrar_compra`, `adjuntar_comprobante`, `modificar_licitacion` (registrar_pago), `registrar_fondo_rendicion` y
  `registrar_gasto_rendicion` aceptan `comprobante_ref` (id del mensaje de WhatsApp o sha de la bandeja) en vez de `foto`:
  nunca copies una foto en base64. El comprobante queda usado y no se pega dos veces (`reusar_comprobante: true` solo con el sí del dueño).
- `aplicar_seguros` solo pega fotos en movimientos que ya existen; registrar algo nuevo es con `decidir`, uno por uno.
