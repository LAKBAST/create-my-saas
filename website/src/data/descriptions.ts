import type { Lang } from './i18n';

// Meta descripciones de la portada y de las páginas que sync-docs copia de docs/.
// Van aquí y no en el frontmatter porque [...slug].astro muestra esa descripción
// bajo el título, y estas son solo para buscadores y redes.
export const homeDescription: Record<Lang, string> = {
	es: 'Genera la base de tu SaaS con una CLI open source: autenticación, equipos, billing con Stripe y panel de administración. Tú eliges backend y frontend.',
	en: 'Generate the foundation of your SaaS with an open source CLI: authentication, teams, Stripe billing and an admin dashboard. You pick backend and frontend.',
};

const reference: Record<string, Record<Lang, string>> = {
	'admin-dashboard': {
		es: 'Panel de administración global de tu SaaS: cómo conceder y revocar el acceso, qué usuarios, organizaciones y suscripciones consulta y su contrato HTTP.',
		en: 'Global admin dashboard for your SaaS: how to grant and revoke access, which users, organizations and subscriptions it shows, and its HTTP contract.',
	},
	'api-contract': {
		es: 'Tipos TypeScript que comparten los frontends de create-my-saas: autenticación, organizaciones, facturación y administración, y qué ofrece cada backend.',
		en: 'TypeScript types shared by the create-my-saas frontends: authentication, organizations, billing and administration, and what each backend offers.',
	},
	'cli-usage': {
		es: 'Comandos de la CLI create-my-saas: generar un proyecto, configurarlo con setup, comprobarlo con doctor, cargar datos de prueba y combinar plantillas.',
		en: 'create-my-saas CLI commands: generate a project, configure it with setup, check it with doctor, load demo data and combine templates.',
	},
	contributing: {
		es: 'Cómo contribuir a create-my-saas: qué cambios encajan, cómo preparar el entorno, qué comprobaciones pasar y cómo abrir una pull request.',
		en: 'How to contribute to create-my-saas: which changes fit, how to set up your environment, which checks to run and how to open a pull request.',
	},
	deployment: {
		es: 'Despliega tu SaaS con Docker Compose: entorno local, migraciones, requisitos de producción y preset para Coolify, según las plantillas que elijas.',
		en: 'Deploy your SaaS with Docker Compose: local environment, migrations, production requirements and a Coolify preset, adapted to your templates.',
	},
	development: {
		es: 'Comprobaciones para desarrollar create-my-saas: validación de manifiestos, tests de la CLI y pruebas E2E de navegador por backend y frontend.',
		en: 'Checks for developing create-my-saas: manifest validation, CLI tests and browser E2E tests for each backend and frontend combination.',
	},
	'extension-manifests': {
		es: 'Crea extensiones para create-my-saas: estructura del manifiesto, compatibilidad, dependencias, overlays, migraciones y variables de entorno.',
		en: 'Build extensions for create-my-saas: manifest structure, compatibility, dependencies, overlays, migrations and environment variables.',
	},
	'product-models': {
		es: 'Elige entre SaaS individual, de equipos o mixto: cómo cambian el registro, las organizaciones y las suscripciones, y qué backends admiten cada modelo.',
		en: 'Choose an individual, teams or mixed SaaS: how sign-up, organizations and subscriptions change, and which backends support each product model.',
	},
	project: {
		es: 'Qué busca create-my-saas Community: generar la base de un SaaS desde la terminal con plantillas autosuficientes, y cuáles son sus líneas de trabajo.',
		en: 'What create-my-saas Community aims for: generating the foundation of a SaaS from the terminal with self-contained templates, and its lines of work.',
	},
	releasing: {
		es: 'Cómo se publica la CLI de create-my-saas en npm: configuración de Trusted Publisher, creación de una release con un tag y verificación posterior.',
		en: 'How the create-my-saas CLI is published to npm: Trusted Publisher setup, creating a release from a tag and verifying it afterwards.',
	},
	'template-manifests': {
		es: 'Referencia de template.manifest.json: campos, capacidades, catálogo de backends y frontends, compatibilidad y pasos para añadir una plantilla.',
		en: 'template.manifest.json reference: fields, capabilities, backend and frontend catalog, compatibility and how to add a new template.',
	},
	'template-parity': {
		es: 'Qué comparten y en qué se diferencian las plantillas FastAPI, NestJS y Fastify, y los frontends Next.js, React Router y Astro, de create-my-saas.',
		en: 'What the FastAPI, NestJS and Fastify templates and the Next.js, React Router and Astro frontends of create-my-saas share, and where they differ.',
	},
	troubleshooting: {
		es: 'Soluciona errores de create-my-saas: plantillas incompatibles, conflictos al actualizar, avisos de doctor, PostgreSQL, Redis, email y Stripe.',
		en: 'Fix create-my-saas errors: incompatible templates, upgrade conflicts, doctor warnings, PostgreSQL, Redis, email and Stripe.',
	},
	upgrading: {
		es: 'Actualiza un proyecto generado con create-my-saas upgrade sin perder tus cambios: simulación previa, fusión de archivos, conflictos y módulos Pro.',
		en: 'Upgrade a generated project with create-my-saas upgrade and keep your changes: dry run, file merging, conflicts and Pro modules.',
	},
};

/** Descripción de una página de referencia (id: "referencia/x" o "en/reference/x"). */
export function referenceDescription(lang: Lang, id: string): string | undefined {
	const slug = id.match(/^(?:referencia|en\/reference)\/(.+)$/)?.[1];
	if (!slug) return undefined;
	const description = reference[slug]?.[lang];
	if (!description) throw new Error(`Falta la meta descripción de "${id}" en src/data/descriptions.ts`);
	return description;
}
