# Envíos de Kay pedidos por el conector (01/12)

Herramientas del conector MCP "Rubik" (también en el token de servicio de la oficina, `RUBIK_MCP_TOKEN`):

- **`enviar_por_whatsapp`** `{numero, mensaje, archivo_url?, confirmado_por, confirmacion, pedido_por?, idempotencia}`
- **`enviar_por_mail`** `{correo, asunto, mensaje, archivo_url?, confirmado_por, confirmacion, pedido_por?, idempotencia}`

Rubik **no envía**: valida, registra y le pasa el pedido a Kay, que lo manda desde **su** número de WhatsApp o **su**
correo (`functions/envios/index.js`).

## Reglas

- **Confirmación**: quien llama confirma con el usuario antes (destino, mensaje y archivo). `confirmado_por` (quién dijo que
  sí) y `confirmacion` (lo que dijo) son obligatorios y quedan en el registro. El servidor no ve esa charla: la oficina es
  responsable de preguntar.
- **Registro**: `envios_kay/{id}` = canal, destino, asunto, mensaje, archivo, `pedido_por`, `confirmado_por`, `confirmacion`,
  cuenta y vía, `creado`, `estado` (`pendiente` → `enviado` | `fallo`) y `resultado` de Kay. Lo lee el dueño (hub) y Kay con
  `envios_registro`.
- **Límite**: 20 envíos por hora entre los dos canales (`config/envios_kay/limite_hora` lo cambia; máximo 500). Pasado el
  límite: error 429.
- **Archivos**: solo `gs://rubik-bolivia-oficina/<ruta>` (bucket privado). Se valida que exista y pese ≤ 15 MB; nunca se
  acepta un link externo ni otro bucket ni rutas con `..`. Lo lee la cuenta de servicio de las Functions de rubik-bolivia y
  Kay lo pide con `envio_archivo {id}` (base64).
- **Idempotencia**: repetir la misma `idempotencia` devuelve el mismo pedido, no lo duplica.
- **Números**: con código de país (8 dígitos = Bolivia, se antepone 591).

## Del lado de Kay

1. Llega un aviso `enviar_whatsapp` o `enviar_mail` (empujado al instante o con `avisos_pendientes`): `datos` = `envio_id`,
   `destino`, `asunto`, `mensaje`, `archivo` ({nombre, mime, bytes} o null).
2. Si hay archivo: `envio_archivo {id: envio_id}`.
3. Enviar desde el número o el correo de Kay. El usuario ya confirmó en la oficina: no volver a preguntar.
4. `envio_resultado {id: envio_id, estado: enviado | fallo, detalle}` y `avisos_confirmar`.

## Permiso del bucket (una vez, Cloud Shell)

```bash
gcloud storage buckets add-iam-policy-binding gs://rubik-bolivia-oficina --member=serviceAccount:4153087958-compute@developer.gserviceaccount.com --role=roles/storage.objectViewer --project=rubik-bolivia
```
