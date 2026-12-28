# Cómo contribuir

Gracias por querer mejorar create-my-saas. El repositorio es público y acepta
contribuciones mediante pull requests contra `main`: haz un fork, trabaja en una
rama y abre el PR desde ella. Al contribuir aceptas que tu código se distribuya
bajo la [licencia MIT](./LICENSE) del proyecto.

Este repositorio es create-my-saas Community. create-my-saas Pro es un producto
comercial aparte, con módulos adicionales que se contratan en la
[Tienda LAKBAST](https://tienda.lakbast.com/store); lo que aportes aquí sigue
siendo MIT y forma parte de Community.

## Antes de empezar

- **Errores y propuestas**: abre un [issue](https://github.com/LAKBAST/create-my-saas/issues/new/choose)
  con la plantilla correspondiente. Busca antes si ya existe uno parecido.
- **Cambios grandes**: una plantilla nueva, una capacidad nueva o un cambio en el
  contrato HTTP necesitan un issue previo para acordar el enfoque antes de
  escribir código.
- **Seguridad**: no publiques vulnerabilidades en un issue. Usa
  *Security → Report a vulnerability* en el repositorio para informar en privado.
- **Rumbo del proyecto**: la [visión de Community](./docs/project.md) explica qué
  busca el proyecto y qué queda fuera.

## Qué encaja

- Correcciones y mejoras en la CLI (`packages/cli`), las plantillas
  (`templates/`), las extensiones (`extensions/`) y la documentación (`docs/`).
- Plantillas nuevas, siempre que sean autosuficientes: cada una declara su
  manifiesto, sus capacidades y su compatibilidad, y amplía las pruebas. Consulta
  [los manifiestos de plantillas](./docs/template-manifests.md).
- Cambios de comportamiento que mantengan la equivalencia entre plantillas.
  FastAPI define el contrato HTTP de referencia; si cambias un endpoint, aplica el
  cambio en los demás backends y frontends afectados y actualiza
  [la equivalencia de plantillas](./docs/template-parity.md) y
  [el contrato API](./docs/api-contract.md).

No se aceptan secretos, archivos `.env` reales, artefactos generados
(`node_modules`, `dist`, cachés) ni dependencias de registros o servicios privados.
La CI lo comprueba con `npm run audit:public`.

## Preparar el entorno

1. Haz un fork y clónalo.
2. Instala Node.js 24. La parte `cli` no necesita instalar dependencias.
3. Para trabajar en una plantilla, sigue el README de su carpeta: cada starter
   tiene sus propias dependencias, su gestor de paquetes y sus comprobaciones.

## Comprobaciones antes del PR

Desde la raíz, ejecuta la verificación completa de CI (incluida la matriz que
los workflows remotos seleccionan según los cambios):

```sh
npm run ci:local
```

Necesitas Bash, Node.js 24, pnpm 11, Python 3.13 (gestionado por uv si es
necesario), uv y Docker en funcionamiento. Para Playwright, instala previamente
las dependencias del sistema (`pnpm install --frozen-lockfile` y
`pnpm exec playwright install-deps chromium` en Linux). El script instala las
dependencias bloqueadas y Chromium. La primera ejecución necesita conexión a
los registros de paquetes y de imágenes.

Puedes comprobar solo una parte con `npm run ci:local -- <parte>`:

| Parte | Comprobaciones |
| --- | --- |
| `cli` | Auditoría pública, manifiestos y pruebas del generador. |
| `generated`, `static-site`, `billing` | Generación, metadatos, proxy y compilación de la extensión Billing. |
| `fastapi`, `nestjs`, `fastify` | Migraciones, integración PostgreSQL/Redis y pruebas de cada backend; tipos y lint según la CI. |
| `astro`, `nextjs`, `react-router` | Tipos, lint y compilación según la CI. |
| `images` | Construcción de la imagen final de cada plantilla y, en los backends, de la de migraciones. `CI_LOCAL_TEMPLATE=backend/nestjs` limita la parte a una plantilla. |
| `http`, `browser` | Las nueve combinaciones de proyectos generados del workflow, con contrato HTTP o Playwright headless. |
| `models` | Cuatro contratos de modelos de producto y sus cuentas de demo. |
| `docs`, `package` | Compilación de la web documental e inspección del paquete con `npm pack --dry-run`. |

Por ejemplo, `npm run ci:local -- fastapi` verifica FastAPI sin instalar los
frontends. Las matrices se obtienen de `.github/scripts/affected-jobs.mjs` y
`.github/scripts/affected-product-models.mjs`. Cada trabajo con integración
recibe contenedores PostgreSQL y Redis nuevos, con puertos asignados por Docker
en loopback. Se eliminan al terminar, incluso ante error o interrupción, junto
con las imágenes descargadas por el script. Las imágenes preexistentes y las
cachés de dependencias se conservan. Playwright se ejecuta sin abrir ventanas ni
generar capturas, vídeos o trazas. El comando devuelve un código distinto de
cero si falla alguna comprobación y muestra el tiempo transcurrido.

En Windows, usa WSL con Docker disponible. Dos pruebas de la CLI que crean
symlinks pueden fallar con `EPERM` en Windows nativo.

Consulta [desarrollo y comprobaciones](./docs/development.md) para más detalles
sobre la matriz de proyectos generados.

## Ramas, commits y pull requests

- Crea la rama desde `main` con un prefijo que indique el tipo:
  `fix/`, `feat/`, `docs/` o `chore/`.
- Escribe los commits en español con prefijo de
  [Conventional Commits](https://www.conventionalcommits.org/) y la descripción
  en imperativo, por ejemplo `fix: Corregir la recuperación de contraseña en
  Astro`. Explica en el cuerpo el motivo del cambio.
- Un PR resuelve una sola cosa. Rellena la plantilla del PR: qué cambia, por qué
  y cómo lo has probado.
- Si el cambio es visible para quien usa la CLI o los proyectos generados, añade
  una entrada en la sección `[Unreleased]` de [`CHANGELOG.md`](./CHANGELOG.md).
- La documentación de la web sale de `docs/`. Edita siempre `docs/*.md` y su
  traducción al inglés en `docs/en/*.md`, nunca las copias de
  `website/.generated/`, que se generan al compilar. La web no compila si falta la
  traducción de alguna página.
- La web muestra la documentación de cada versión publicada, tomada de su tag:
  descarga los tags con `git fetch --tags` antes de compilarla. Tus cambios aparecen
  en `/next/`, como «Sin publicar», y pasan a la raíz con la siguiente versión. Para
  corregir una errata de una versión ya publicada, abre un PR que solo cambie páginas
  de documentación: al fusionarlo, el equipo puede
  [publicarlo al momento](./docs/releasing.md#corregir-la-documentación-publicada).
- En tu primer PR, la CI espera a que una persona del equipo la apruebe antes de
  ejecutarse.

## Publicación

Las versiones las publica el equipo que mantiene el proyecto siguiendo
[el procedimiento de publicación](./docs/releasing.md). No cambies `version` en
los `package.json` dentro de un PR.
