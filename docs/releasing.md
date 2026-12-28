# Publicar la CLI

El paquete npm se llama `@lakbast/create-my-saas`. Hasta `1.16.0` se publicó como
`@soymanolo/create-my-saas`, que queda deprecado; `upgrade` sigue descargando de
ahí las versiones antiguas. El workflow `.github/workflows/publish.yml` se activa
cuando llega a `main` una versión de `package.json` que no tiene tag. Ejecuta la
verificación completa, publica el paquete y crea el tag y la GitHub Release con las
notas de su sección del changelog.

## Configuración única antes de la primera publicación

1. Inicia sesión en npm con una cuenta propietaria de la organización `lakbast`
   y activa 2FA.
2. Crea el paquete público `@lakbast/create-my-saas` mediante la primera
   publicación manual. npm exige que el paquete exista antes de configurar una
   relación de confianza. No uses el token de npm en el repositorio ni en
   GitHub Actions.
3. En npm, abre **Packages → @lakbast/create-my-saas → Settings → Trusted
   Publisher** y registra GitHub Actions con estos valores:

   | Campo | Valor |
   | --- | --- |
   | Organización o usuario | `LAKBAST` |
   | Repositorio | `create-my-saas` |
   | Workflow | `publish.yml` |
   | Environment | dejar vacío |
   | Acción permitida | `npm publish` |

   Esta relación usa credenciales OIDC de corta duración. El workflow necesita
   `id-token: write` para solicitarlas, pero no guarda credenciales de npm.

4. Verifica que el paquete con scope `@lakbast` sea público. El workflow
   ejecuta `npm publish` sin `--access public`; no convierte un paquete privado
   en público.

El siguiente procedimiento corresponde al arranque de `1.17.0`, la primera
versión con el scope `@lakbast`, y no debe repetirse para una versión ya
publicada. La primera publicación manual del paquete con scope se realiza desde
la raíz de un checkout limpio de esa versión:

```sh
npm login
npm publish --access public
```

No copies el token de npm a este repositorio, a secretos de GitHub ni a un chat.
Después de esa publicación inicial, configura el proveedor de confianza y crea
el tag y la GitHub Release `v1.17.0`. Después, las publicaciones serán
automáticas. Por último, depreca el paquete anterior:

```sh
npm deprecate @soymanolo/create-my-saas "Movido a @lakbast/create-my-saas"
```

## Crear una release

Se publica una versión nueva solo si cambia el contrato público de extensiones o
si hay mejoras reales en las plantillas o la CLI. La decisión es tuya: consiste en
fusionar la PR de versión.

1. Cuando `main` recibe cambios en las plantillas, las extensiones o la CLI, el
   workflow **Release pull request** abre o actualiza la PR `chore: Release vX.Y.Z`
   desde la rama `release/next`. Sube la versión de la CLI y la de cada plantilla o
   extensión modificada, y mueve `[Unreleased]` a su sección del changelog.
   Los cambios que solo afectan a documentación o pruebas no abren la PR, tampoco al
   ejecutar el workflow a mano: responde «Nothing to publish». Mientras tanto, la
   documentación nueva se ve en `/next/` y llega a la raíz de la web con la siguiente
   versión que tenga cambios en las plantillas, las extensiones o la CLI. Una errata se
   puede [corregir antes](#corregir-la-documentación-publicada).
2. Revisa el changelog. Las PR que no escribieron nada en `[Unreleased]` aparecen
   con su título, y la descripción de la PR las señala. Para mejorarlas, edita
   `CHANGELOG.md` en `release/next`; desde ese momento la rama deja de actualizarse
   sola y los cambios posteriores se indican en un comentario.
3. Fusiona la PR con la CI en verde. **Publish CLI** repite la verificación
   completa, publica `@lakbast/create-my-saas` con la etiqueta `latest` y crea el
   tag `vX.Y.Z` y la GitHub Release. No hay que subir ningún tag a mano. Al terminar
   vuelve a publicar la web, que toma del tag la documentación de la versión nueva.

La versión es *minor* si el changelog tiene una sección `### Added` y *patch* en los
demás casos. Para otra versión, ejecuta **Release pull request** desde la pestaña
Actions y elige el nivel justo antes de fusionar: el siguiente cambio en `main`
vuelve a calcularlo.

El workflow necesita que en **Settings → Actions → General** esté activada la
opción **Allow GitHub Actions to create and approve pull requests**.

Si falla la publicación, corrige la causa y relanza los trabajos fallidos: si la
versión ya está en npm, no se vuelve a publicar y solo se completa lo que falte: el
tag, la GitHub Release y el lanzamiento de la web.

Si la versión se ha publicado pero la web no la muestra, ejecuta **Docs website** desde
la pestaña Actions, en la rama `main`. Solo publica la web, así que se puede repetir.

No reutilices ni muevas tags publicados: npm no permite reemplazar una versión
existente. Para corregir una release, publica una nueva versión SemVer.

## Corregir la documentación publicada

Una errata de una versión publicada se corrige sin sacar otra:

1. Fusiona en `main` una PR que solo modifique páginas de `docs/`, `CONTRIBUTING.md` o
   `website/src/content/docs/`. Así la siguiente versión también la lleva.
2. En la pestaña Actions, ejecuta **Publish docs fix** en `main` con el número de esa PR.
   Para corregir una versión anterior, indica también cuál, por ejemplo `1.16`; hace
   falta una ejecución por versión.

El workflow copia el cambio a la rama `docs-fixes/vX.Y.Z` de esa versión y vuelve a
publicar la web. No toca npm ni los tags. Falla sin cambiar nada si la PR no está
fusionada, si modifica otros archivos, si añade o quita páginas o si el texto de esa
versión es distinto y no se puede aplicar. Al publicar otro parche, la web usa su tag y
la rama anterior ya no hace falta.

## Verificación posterior

Comprueba la versión publicada e instala la CLI sin usar el checkout:

```sh
npm view @lakbast/create-my-saas version
npx @lakbast/create-my-saas@latest example-saas --backend nestjs --frontend nextjs
```

La configuración efectiva de Trusted Publishing y la procedencia del paquete
se comprueban en npm y en el resultado de la publicación; el código del workflow
por sí solo no confirma que esa relación externa esté configurada.
