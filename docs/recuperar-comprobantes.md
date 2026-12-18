# Recuperar comprobantes del WhatsApp

**Por qué existe**: desde el 11/12/2026 la oficina (el cerebro de WhatsApp) registraba compras con `registrar_compra`, que
no aceptaba foto hasta el PR #430. Las compras quedaron cargadas, pero sin la foto del comprobante. Además, casi
ningún pago de mano de obra tenía la foto del QR.

## Cómo se usa (dueño, desde el celular)

1. En WhatsApp, abrir el chat (con Kay, con un trabajador o con un proveedor). Tocar ⋮ → Más → Exportar chat →
   Incluir archivos, y guardar el .zip.
2. En la app, abrir **Recuperar comprobantes** (desde el inicio o desde Compras) → **Subir chat (.zip)**. También se
   pueden elegir fotos o PDF sueltos.
3. La app abre el .zip en el teléfono y deja fuera los stickers, los audios y los videos. Cada foto se comprime
   (JPEG, 1600 px) y se manda de a una con la fecha, el autor y el texto que la acompañaba en el chat.
4. El servidor guarda cada foto en `recuperar/{lote}/{sha}`. La IA la lee (modelo rápido; la misma foto nunca se lee
   dos veces, `recuperar_sha`) y la cruza con todo lo cargado:
   - las compras (`/compras`);
   - los pagos de mano de obra (licitaciones);
   - los movimientos de rendición (`/caja_chica`).
5. La pantalla muestra cinco grupos: **Seguros**, **Con dudas**, **No están cargados**, **Pegados** y **No son
   comprobantes**. "Pegar aquí" (o "Pegar los N seguros") es el sí del dueño. Nada se pega solo, y nunca se pisa una
   foto que ya esté (salvo que se confirme "reemplazar").

## Cruce (`cruzar` en `functions/recuperar/api.js`)

| Señal | Puntos |
|---|---|
| Mismo nro de transacción (en la nota, el concepto o el nro) | +100 |
| Misma factura (nro y NIT) | +100 |
| Mismo monto (±0,50) | +40 |
| Mismo día | +30 |
| A 2 días o menos | +20 |
| A 7 días o menos | +5 |
| Mismo nombre | +15 |
| El registro ya tiene foto | −50 |

Si coincide solo el monto y la fecha está a más de 7 días, se descarta. Un candidato es "segura" cuando es el primero,
tiene 70 puntos o más y le saca 20 al segundo.

## Piezas

- `functions/recuperar/api.js`: acciones `crear_lote`, `leer`, `ver`, `lotes`, `aplicar` y `descartar`.
- `functions/recuperar/lector.js`: la lectura con Claude.
- `functions/recuperar/index.js`: `recuperarApi` → `/api/recuperar`, solo el dueño.
- Para pegar, usa las operaciones de cada módulo:
  - `compras.adjuntar_comprobante`;
  - `licitaciones.adjuntar_comprobante_pago` (nueva);
  - `rendiciones.adjuntar_comprobante`.
- `public/recuperar.html`.
- Pruebas: `tools/recuperar` (lector falso, gasto cero).

## Pendiente

- Registrar desde la misma pantalla lo que "No está cargado" (hoy: mandárselo a Kay o cargarlo en Compras).
- Que la oficina mande sola a un lote las fotos que ya recibió desde el 08/12 (repo oficina-rubik).
