# Token de servicio del conector MCP (oficina de agentes)

Para la oficina de agentes (`tugallo80/oficina-rubik`, función `pedido`): Tomás cotiza en la app de Rubik llamando al
conector MCP `rubikMcp` desde la API de Anthropic, **sin login OAuth**.

- **Secreto**: `RUBIK_MCP_TOKEN` en Secret Manager de `rubik-bolivia` (versión `latest`). Nunca en el repo ni en la base.
- **Formato**: `rbk_svc_` + 43 caracteres base64url. Se manda como `Authorization: Bearer rbk_svc_…` (en la API de
  Anthropic: `mcp_servers[].authorization_token`, sin el `Bearer`).
- **URL**: `https://us-central1-rubik-bolivia.cloudfunctions.net/rubikMcp/mcp` (o `https://rubikbolivia.com/mcp`).
- **Qué puede** (desde el 01/12): ve y cotiza en **todos los clientes**, pero solo deja **borradores**. Herramientas:
  `listar_clientes`, `listar_proyectos`, `crear_proyecto`, `abrir_cotizacion`, `registrar_mensaje_del_dueno`,
  `registrar_lectura_de_archivo`, `buscar_base`, `medicion_3d`, `armar_borrador`, `ver_borrador`, `listar_requerimientos`,
  `leer_requerimiento`, y los envíos de Kay `enviar_por_whatsapp` y `enviar_por_mail` (`docs/envios-kay.md`).
  - guardar_en_base: solo materiales y mano de obra, sin reemplaza, con la aprobación textual del dueño registrada en la conversación.
  - Desde el 09/12: `poner_imagen_item`, `poner_imagen_proyecto`, `cambiar_impuestos`, `cambiar_entrega`, `generar_pdf_presupuesto`.
  - Desde el 10/12 (con el «dale» de Renzo): `crear_cliente`, `ver_presupuesto`, `listar_cotizaciones`, `nueva_version`,
    `aplicar_al_presupuesto`, `activar_version`, `aprobar_version` (estas tres siguen exigiendo `dueño:<id>`) y `paquete_contador`.
  - Desde el 11/12 (pedido de Renzo): **todas** las herramientas que ve su cuenta (licitaciones, pagos, compras con `registrar_compra`, estados, `borrar_de_base`…). Las que deciden cosas del dueño siguen exigiendo `dueño:<id>`; `guardar_en_base` sigue limitado a materiales y mano de obra. Queda registrado como
  `servicio:oficina`. Ve los dos espacios (Rubik y la Sociedad Rubik × Strativa) y cada cliente, proyecto, requerimiento y
  cotización trae el campo `espacio` (`rubik` | `sociedad`; `docs/sesiones/12-sociedad.md`). Para volver a limitarlo a ciertos clientes: `clientes: {cid: nombre}` en `SERVICIOS.oficina`
  (`functions/mcp/servicio.js`); hasta el 01/12 era solo STRATIVA (`-OwsVUU9wnT_iVM5jQ9S`).
- **Cómo lo valida** (`functions/mcp/servicio.js`): lee el secreto con la cuenta de cómputo de las Functions (caché 60 s) y
  compara hashes en tiempo constante. Si el secreto no existe o está deshabilitado, el token no vale; el login normal de
  claude.ai sigue igual.

## Crear, revocar, rotar (Cloud Shell, rubik-bolivia)

Crear (o rotar: agrega una versión nueva; la anterior deja de valer en ≤ 1 min), con los permisos de lectura para
`rubikMcp` (cuenta de cómputo) y `pedido` (`oficina-pedido@`), y `viewer` para la CI de la oficina:

```bash
P=rubik-bolivia; T="rbk_svc_$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)"; (gcloud secrets describe RUBIK_MCP_TOKEN --project=$P >/dev/null 2>&1 || gcloud secrets create RUBIK_MCP_TOKEN --project=$P --replication-policy=automatic -q) && printf %s "$T" | gcloud secrets versions add RUBIK_MCP_TOKEN --project=$P --data-file=- -q && unset T && for M in 4153087958-compute@developer oficina-pedido@rubik-bolivia.iam; do gcloud secrets add-iam-policy-binding RUBIK_MCP_TOKEN --project=$P --member=serviceAccount:$M.gserviceaccount.com --role=roles/secretmanager.secretAccessor -q >/dev/null; done && gcloud secrets add-iam-policy-binding RUBIK_MCP_TOKEN --project=$P --member=serviceAccount:github-oficina-rubik@rubik-bolivia.iam.gserviceaccount.com --role=roles/secretmanager.viewer -q >/dev/null && echo LISTO
```

Revocar (vale en ≤ 1 min; `pedido` vuelve a la cotización grabada si no puede usar el conector):

```bash
gcloud secrets versions disable latest --secret=RUBIK_MCP_TOKEN --project=rubik-bolivia
```

Nota: la cuenta de cómputo por defecto la comparten varias Functions de rubik-bolivia; el permiso es solo sobre este secreto.
