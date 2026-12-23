# Bandeja de comprobantes de WhatsApp (23/12/2026)

## Problema
Para pegar un comprobante, las herramientas pedían la foto **dentro del mensaje del modelo** (base64). Un modelo no puede
copiar ~1 MB de texto en una llamada: Kay registraba el pago (monto, nro de transacción) y la foto se caía
("la imagen es demasiado pesada para subirla desde acá"). De ahí los pagos y compras sin comprobante en las rendiciones.

## Solución: la foto nunca pasa por el modelo
1. **Kay sube cada foto o PDF del dueño apenas llega** (código de Kay, no el modelo): `kayApi → bandeja_guardar
   { ref: id del mensaje, foto, archivo: {nombre, fecha, hora, autor, texto} }`. Es un lote permanente de Recuperar
   comprobantes (`recuperar/bandeja_whatsapp`, índice `refs/{sha del id}`): se guarda en Storage y la IA lo lee
   (monto, fecha, nro de transacción o factura, a quién se pagó).
2. **Referencia en vez de foto**: toda herramienta del conector que recibe `foto` (registrar_compra, adjuntar_comprobante,
   modificar_licitacion → registrar_pago, registrar_fondo_rendicion, registrar_gasto_rendicion) acepta `comprobante_ref`
   (id del mensaje o sha). El servidor busca el archivo, lo pega y lo marca **usado** (`aplicado`): el mismo comprobante no
   se pega en otro movimiento salvo `reusar_comprobante: true` con el sí del dueño.
3. **Sin foto no hay pago por WhatsApp**: `usar_conector modificar_licitacion registrar_pago` sin `comprobante_ref`
   se rechaza salvo `sin_comprobante: true` (el dueño dijo que no hay).
4. **Se pega sola solo si es exacta**: al guardar y en el barrido, un comprobante se pega en un movimiento existente SOLO si
   coincide el nro de transacción o de factura **y** el monto, es la única opción así y el movimiento no tiene foto.
   Nunca se registra una compra o un pago nuevo de forma automática.
5. **Barrido y aviso**: cada vez que Kay pide `avisos_pendientes` (~30 min) se barre la bandeja (como mucho cada 3 h).
   Lo que lleva más de 24 h sin movimiento genera un aviso `comprobantes_sin_movimiento` (una vez por archivo).
6. **Fotos que Kay pega por su cuenta** (registrar_compra, rendición, cobro…): Kay manda `bandeja_ref` (id del mensaje) en
   esa acción de kayApi y la foto queda usada. Si no, el barrido la marca `ya_tenia_foto` cuando el movimiento exacto (nro +
   monto) ya tiene foto.
7. `recuperar_comprobantes` → `aplicar_seguros` ahora **solo pega** fotos seguras en movimientos sin foto; registrar algo
   nuevo es siempre una decisión del dueño (`decidir`, uno por uno).

## Código
- `functions/recuperar/bandeja.js` (guardar, resolver, marcarUsado, barrer).
- `functions/mcp/herramientas.js` → `llamar`: `comprobante_ref` / `sin_comprobante` / `reusar_comprobante`.
- `functions/kay-api.js`: `bandeja_guardar`, `bandeja_barrer`, barrido en `avisos_pendientes`, regla del pago sin comprobante,
  `adjuntar_comprobante` en `ESCRITURA_KAY`. kayApi usa el secreto `ANTHROPIC_API_KEY` (el mismo lector de Recuperar).
- Kay (repo desarrollo-personal, `functions/recepcionista.js`): sube a la bandeja y traduce la etiqueta de la foto (F1A2B3)
  a `comprobante_ref`.

## Siguiente capa (pendiente): conciliación con el extracto del banco
Subir el extracto mensual y cruzar cada salida con un movimiento por nro de transacción, monto y fecha.
