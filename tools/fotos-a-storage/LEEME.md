# Fotos base64 de /proyectos → Storage

**Por qué:** la descarga de la Realtime Database (SKU "Outgoing Bandwidth") subió +595 % en dic-2026: 4,14 GiB en 5 días.
Muchas pantallas guardaban las fotos como texto base64 dentro de `proyectos/{cid}/{pid}/…`, así que cada lectura de
un proyecto (o de `proyectos` entero) bajaba todas sus fotos.

- **Fotos nuevas:** desde este cambio, `public/js/fotos-storage.js` las sube a Storage y en la base queda la URL
  (en el mismo campo, así ninguna pantalla se rompe). No hay que hacer nada.
- **Fotos viejas:** quedan en la base hasta correr `migrar.js` (este LEEME). Lo corre el dueño: la cuenta de
  Claude no puede leer la base.

Cada foto queda en Storage como `proyectos/{cid}/{pid}/img/{hash}.{jpg|png|webp|gif}`. Es el mismo nombre que usa
la app, así que la misma foto nunca se sube dos veces.

## Pasos (desde el celular, ~10 minutos)

**0. Antes:** que el PR esté mergeado y desplegado (si no, las fotos nuevas siguen entrando en base64).
Y que exista el respaldo de hoy (automático, ver `docs/respaldos.md`).

**1. Abrir Cloud Shell** con la cuenta dueña: https://shell.cloud.google.com/?project=rubik-bolivia

**2. Bajar el script** (si el repo es público; si ya es privado, pedirle a Claude el bloque para pegar):

```bash
mkdir -p ~/fotos-a-storage && cd ~/fotos-a-storage
for f in migrar.js nucleo.js package.json; do curl -fsSLO "https://raw.githubusercontent.com/tugallo80/renzoderoma-/main/tools/fotos-a-storage/$f"; done
npm install --no-audit --no-fund
```

**3. Contar, sin cambiar nada:**

```bash
node migrar.js --dry-run
```

Muestra cuántas fotos base64 hay, cuántos MB ocupan, en qué sección (presupuesto, cad, producción…) y los 10
proyectos más pesados. Solo rutas y tamaños: ningún dato de clientes. **Mandale esa salida a Claude.**
(Esta lectura baja `proyectos` una vez: cuesta lo mismo que abrir Tesorería una vez.)

**4. Migrar:**

```bash
node migrar.js --aplicar
```

Pide escribir `SI`. Para cada foto: la sube a Storage y reemplaza el base64 por la URL **solo si esa foto no cambió
mientras tanto** (transacción sobre esa hoja). Se puede usar la app mientras corre. Si se corta, se vuelve a correr:
lo ya hecho no se repite. Al final dice cuántas reemplazó y deja un registro `registro-fotos-<fecha>.jsonl`
(rutas y URLs, sin fotos). Para probar primero con un solo proyecto: `node migrar.js --aplicar --proyecto <cid>/<pid>`.

**5. Probar en la app:** abrir un presupuesto con fotos, ver que se vean y bajar su PDF.

**Si algo se ve mal — deshacer:**

```bash
node migrar.js --revertir registro-fotos-<fecha>.jsonl
```

Vuelve a poner el base64 original (lo baja de Storage) en cada hoja que todavía tenga la URL de la migración.

## Si falla

- `Sin permiso para leer la base`: no estás en Cloud Shell con la cuenta dueña. Revisar con `gcloud config list account`.
- Con otra credencial: `RUBIK_CREDENCIAL=adc node migrar.js --dry-run` usa las Application Default Credentials.
- Errores de Storage (`403`): la cuenta necesita poder escribir en `rubik-bolivia.firebasestorage.app` (el dueño puede).

## Pruebas (sin red)

```bash
node probar.js
```

Prueba `public/js/fotos-storage.js` con un Firebase falso (orden de escrituras, push, fallos de Storage, mismo nombre
de archivo que la migración) y `migrar.js` con un firebase-admin falso (dry-run, aplicar con una hoja que cambia en
el medio, revertir).
