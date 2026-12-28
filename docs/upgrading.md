# Actualizar un proyecto generado

Desde la carpeta del proyecto, con el repositorio de git sin cambios pendientes:

```sh
npx @lakbast/create-my-saas@latest upgrade --dry-run   # qué cambiaría
npx @lakbast/create-my-saas@latest upgrade
```

La CLI regenera el proyecto con la versión de la que viene (descargándola de
npm) y con la actual, y compara cada archivo con tu copia:

- si no lo has tocado, se sustituye por el de la versión nueva;
- si lo has cambiado y la plantilla también, se fusionan las dos versiones;
  cuando chocan quedan marcas `<<<<<<<` que debes resolver (y el comando sale
  con código 2);
- los archivos nuevos de la plantilla se añaden y los que la plantilla elimina
  se borran solo si no los has modificado;
- tus archivos propios no se tocan.

El resumen indica de qué versión a cuál pasan la CLI, las plantillas y los
módulos, y qué tienes que hacer después según los archivos que llegan: instalar
dependencias, revisar variables nuevas de `.env.example` y aplicar migraciones.
`--dry-run` muestra lo mismo sin escribir nada.

Revisa el resultado con `git diff` y haz commit. Los proyectos creados antes de
que `.create-my-saas.json` guardara la versión de la CLI necesitan indicarla una
vez con `--from <versión>`. Las rutas de `unmanaged` en ese archivo no se
actualizan nunca, para lo que hayas personalizado a fondo. Si usaste extensiones
de una carpeta local (por ejemplo, Pro), vuelve a pasar `--extensions-dir`.

## Añadir o actualizar módulos Pro

Con una licencia Pro activa, puedes consultar tus licencias e instalar un módulo
directamente desde la tienda, sin descargar ni extraer archivos a mano:

```sh
create-my-saas pro list
create-my-saas pro add admin-dashboard
create-my-saas pro add pro:admin-dashboard ./mi-saas --version 2.2.0 --dry-run
```

La CLI usa `CREATE_MY_SAAS_TOKEN` o, de forma puntual, `--token <token>`. El
token solo se envía en la cabecera de las peticiones; no se guarda en el
proyecto. La tienda predeterminada es `https://tienda.lakbast.com`; puedes
configurar otra con `CREATE_MY_SAAS_STORE_URL`. `pro add` usa la versión
recomendada compatible con la versión Community del proyecto, salvo que indiques
`--version`. `--dry-run` muestra licencia, versión, feature y comando sin
descargar el módulo. Como `upgrade`, `pro add` exige el proyecto en git y sin
cambios pendientes, y lo comprueba antes de descargar; `--allow-dirty` lo omite.

Los módulos Pro se entregan como carpetas locales y también pueden añadirse o
cambiar de versión en un proyecto ya generado. La fusión es la misma: la base se
genera con los módulos que el proyecto tiene ahora y la versión nueva con los que
quieres tener, así que tus cambios se conservan.

Para añadir un módulo, pasa su ID con `--feature` (repetible) y su carpeta con
`--extensions-dir`:

```sh
npx @lakbast/create-my-saas upgrade --feature object-storage-nestjs --extensions-dir ./pro-object-storage-1.2.0
```

Sus archivos aparecen como añadidos y los registros generados (por ejemplo
`src/extensions/*.generated.ts` en NestJS) y los `.env.example` se fusionan con
los tuyos. Si el proyecto ya usa otros módulos Pro, pasa también sus carpetas con
`--extensions-dir`.

Para cambiar la versión de un módulo, pasa la carpeta de la versión que tiene el
proyecto con `--base-extensions-dir` y la de la versión nueva con
`--extensions-dir` (ambas repetibles):

```sh
npx @lakbast/create-my-saas upgrade --base-extensions-dir ./pro-object-storage-1.1.0 --extensions-dir ./pro-object-storage-1.2.0
```

Sin `--base-extensions-dir`, las carpetas de `--extensions-dir` sirven para las
dos generaciones, como hasta ahora. Antes de generar nada, la CLI compara las
versiones de las carpetas con las que guarda `.create-my-saas.json` y se detiene
si no coinciden, por ejemplo: «El proyecto usa
pro:object-storage-nestjs@1.1.0; pasa su carpeta con --base-extensions-dir.».
Así nunca se calcula una diferencia con la versión equivocada.

Si la versión de la CLI no cambia, solo se actualizan los módulos: la base se
genera con la propia CLI, sin descargar nada. Si la CLI también es más nueva, los
dos cambios llegan juntos. Ambas opciones se combinan con `--dry-run` y
`--allow-dirty`, y el resumen indica los módulos que cambian, por ejemplo
`Módulos: + pro:x@1.2.0, pro:y 1.1.0 → 1.2.0`.

Consulta también [los modelos de producto](./product-models.md) y [el contrato de extensiones](./extension-manifests.md).

## Next.js: portada pública y panel en /app

En la nueva plantilla Next.js, `/` es pública y el panel anterior vive en `/app`. Revisa enlaces, marcadores, pruebas y redirecciones personalizadas. Para conservar el comportamiento anterior, sustituye `app/page.tsx` por el panel protegido de `app/app/page.tsx`, ajusta sus imports al directorio raíz y cambia la navegación y el destino predeterminado tras login de `/app` a `/`. Mantén una copia de tus cambios antes de ejecutar upgrade y resuelve cualquier conflicto manualmente.

## React Router: un solo marco para el panel

Las secciones del panel cuelgan de `layout("routes/panel.tsx", …)` en `app/routes.ts` y ya no llevan `<ProtectedRoute><AppShell>`. Las páginas propias que se envuelven ellas mismas siguen funcionando, dentro o fuera de esa ruta.

- Si `upgrade` deja un conflicto en `app/routes.ts`, conserva el `layout(…)`: pone el menú y comprueba la sesión. Añade tus rutas dentro, o fuera si se envuelven ellas mismas.
- Si deja un conflicto en una sección, conserva tu contenido: funciona con o sin los envoltorios.

## Next.js: un solo marco para el panel

Las páginas que cuelgan de `app/app`, `app/billing`, `app/settings`, `app/account` y `app/admin` comparten ahora un marco que pone `app/components/panel.tsx` desde el layout raíz, y ya no llevan `<ProtectedPage><AppShell>`. `upgrade` aplica el cambio, y tus páginas y los módulos Pro que se envuelven ellos mismos siguen funcionando sin tocarlos.

- Si `upgrade` deja un conflicto en una de esas páginas, conserva tu contenido: funciona con o sin los envoltorios.
- Si `app/layout.tsx` o `app/components/app-shell.tsx` tienen conflictos, resuélvelos antes de compilar: el marco necesita los dos.
- Si una de esas carpetas tiene una página pública o de pantalla completa, sin el menú, muévela a otra carpeta o quita la suya de la lista `sections` de `panel.tsx`. En ese caso, sus páginas deben llevar los envoltorios.
- Para que tus propias secciones compartan el marco, añade su carpeta a `sections`.
